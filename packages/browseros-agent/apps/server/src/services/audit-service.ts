/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Append-only audit log. sequence_no is monotonic per run (per thread for
 * thread-scoped events without a run) so an ordered timeline can always be
 * reconstructed. Never store secrets, provider keys, cookies, session IDs,
 * or raw profile paths in payloads.
 */

import { and, desc, eq, isNull, max, type SQL } from 'drizzle-orm'
import { type BrowserOsDatabase, getDb } from '../lib/db'
import { LOCAL_TENANT_ID } from '../lib/db/client'
import { auditEvents } from '../lib/db/schema'

export const AUDIT_ACTOR_TYPES = [
  'user',
  'operator',
  'agent',
  'system',
  'hermes',
  'n8n',
  'telegram',
] as const
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number]

export interface AppendAuditEventInput {
  runId?: string | null
  threadId?: string | null
  spaceId?: string | null
  requestId?: string | null
  traceId?: string | null
  eventType: string
  actorType: AuditActorType
  actorId?: string | null
  payload?: unknown
  tenantId?: string
  createdAt?: number
}

export class AuditService {
  constructor(private readonly db: BrowserOsDatabase = getDb()) {}

  /**
   * Appends one event. When `tx` is provided the caller owns the surrounding
   * transaction (e.g. restart recovery must be atomic).
   */
  append(
    input: AppendAuditEventInput,
    tx: BrowserOsDatabase = this.db,
  ): string {
    const id = crypto.randomUUID()
    const sequenceNo = this.nextSequenceNo(input, tx)
    tx.insert(auditEvents)
      .values({
        id,
        tenantId: input.tenantId ?? LOCAL_TENANT_ID,
        runId: input.runId ?? null,
        threadId: input.threadId ?? null,
        spaceId: input.spaceId ?? null,
        requestId: input.requestId ?? null,
        traceId: input.traceId ?? null,
        sequenceNo,
        eventType: input.eventType,
        actorType: input.actorType,
        actorId: input.actorId ?? null,
        payloadJson:
          input.payload === undefined ? null : JSON.stringify(input.payload),
        createdAt: input.createdAt ?? Date.now(),
      })
      .run()
    return id
  }

  /** Ordered timeline for one run — sequence_no is authoritative. */
  listForRun(runId: string) {
    return this.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.runId, runId))
      .orderBy(auditEvents.sequenceNo)
      .all()
  }

  /** Ordered timeline for a thread (run + thread scoped events, chronological). */
  listForThread(threadId: string) {
    return this.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.threadId, threadId))
      .orderBy(auditEvents.createdAt, auditEvents.sequenceNo)
      .all()
  }

  private nextSequenceNo(
    input: AppendAuditEventInput,
    tx: BrowserOsDatabase,
  ): number {
    // Per-run sequence when run-scoped; otherwise per-thread for
    // thread-scoped events without a run.
    let where: SQL
    if (input.runId) {
      where = eq(auditEvents.runId, input.runId)
    } else if (input.threadId) {
      where = and(
        eq(auditEvents.threadId, input.threadId),
        isNull(auditEvents.runId),
      ) as SQL
    } else {
      // Tenant/global events: single monotonic stream.
      where = isNull(auditEvents.runId)
    }
    const row = tx
      .select({ value: max(auditEvents.sequenceNo) })
      .from(auditEvents)
      .where(where)
      .get()
    return (row?.value ?? 0) + 1
  }
}

/** Most recent audit event for a run, or null. */
export function latestEventForRun(db: BrowserOsDatabase, runId: string) {
  return (
    db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.runId, runId))
      .orderBy(desc(auditEvents.sequenceNo))
      .limit(1)
      .get() ?? null
  )
}
