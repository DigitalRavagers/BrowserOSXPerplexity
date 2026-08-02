/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Durable run lifecycle contract:
 * - A run row is created BEFORE any model/tool/browser activity; it becomes
 *   `running` only after the create succeeds.
 * - Everything is correlated to the run; audit sequence_no is monotonic.
 * - Terminal states (succeeded/failed/cancelled) are immutable.
 * - Retry = a NEW run with retry_of_run_id + attempt_number+1, never a
 *   silent re-submit of the old one.
 * - Idempotency: (initiator_id, idempotency_key) dedupes caller retries.
 * - Restart recovery runs in ONE transaction before accepting work:
 *   running→failed/server_restarted, awaiting_approval→cancelled/
 *   approval_interrupted_by_restart, queued→cancelled, each audited.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import { type BrowserOsDatabase, getDb } from '../lib/db'
import { LOCAL_TENANT_ID } from '../lib/db/client'
import { pendingApprovals, runs } from '../lib/db/schema'
import { type AuditActorType, AuditService } from './audit-service'
import { ConflictError, NotFoundError, TerminalStateError } from './errors'
import { ThreadsService } from './threads-service'

export const RUN_TRIGGERS = [
  'panel',
  'hermes',
  'mcp',
  'n8n',
  'telegram',
] as const
export type RunTrigger = (typeof RUN_TRIGGERS)[number]

export const RUN_INITIATOR_TYPES = [
  'panel',
  'hermes',
  'n8n',
  'telegram',
  'operator',
  'system',
] as const
export type RunInitiatorType = (typeof RUN_INITIATOR_TYPES)[number]

export const RUN_STATUSES = [
  'queued',
  'running',
  'awaiting_approval',
  'succeeded',
  'failed',
  'cancelled',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
]

const ALLOWED_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ['running', 'cancelled'],
  running: ['awaiting_approval', 'succeeded', 'failed', 'cancelled'],
  awaiting_approval: ['running', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
}

/** Drizzle transaction handle — same sync API as the database object. */
type DbOrTx = BrowserOsDatabase

export interface CreateRunInput {
  threadId: string
  trigger: RunTrigger
  initiatorType: RunInitiatorType
  initiatorId: string
  projectId?: string | null
  policyId?: string | null
  handoffId?: string | null
  browserSessionId?: string | null
  activeTabId?: string | null
  idempotencyKey?: string | null
  requestId?: string | null
  traceId?: string | null
  modelProvider?: string | null
  modelName?: string | null
  tenantId?: string
}

export interface TransitionInput {
  to: RunStatus
  errorCode?: string | null
  errorDetail?: string | null
  actorType?: AuditActorType
  actorId?: string | null
}

const TRANSITION_AUDIT_EVENTS: Partial<Record<RunStatus, string>> = {
  running: 'run_started',
  awaiting_approval: 'run_awaiting_approval',
  succeeded: 'run_succeeded',
  failed: 'run_failed',
  cancelled: 'run_cancelled',
}

/** Initiator types map onto the audit actor enum (panel = the human user). */
const INITIATOR_TO_ACTOR: Record<RunInitiatorType, AuditActorType> = {
  panel: 'user',
  hermes: 'hermes',
  n8n: 'n8n',
  telegram: 'telegram',
  operator: 'operator',
  system: 'system',
}

export class RunsService {
  private readonly audit: AuditService

  constructor(private readonly db: BrowserOsDatabase = getDb()) {
    this.audit = new AuditService(db)
  }

  /**
   * Creates a durable queued run. Idempotent: a second create with the same
   * (initiatorId, idempotencyKey) returns the original run instead of a dup.
   */
  create(input: CreateRunInput) {
    const tenantId = input.tenantId ?? LOCAL_TENANT_ID
    // Parent thread must exist in the same tenant; project (if any) likewise.
    const thread = new ThreadsService(this.db).get(input.threadId, tenantId)
    const projectId = input.projectId ?? thread.spaceId ?? null

    if (input.idempotencyKey) {
      const existing = this.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.initiatorId, input.initiatorId),
            eq(runs.idempotencyKey, input.idempotencyKey),
          ),
        )
        .get()
      if (existing) {
        return { run: existing, deduplicated: true }
      }
    }

    const now = Date.now()
    const id = crypto.randomUUID()
    try {
      this.db
        .insert(runs)
        .values({
          id,
          tenantId,
          threadId: input.threadId,
          spaceId: projectId,
          trigger: input.trigger,
          initiatorType: input.initiatorType,
          initiatorId: input.initiatorId,
          status: 'queued',
          policyId: input.policyId ?? null,
          handoffId: input.handoffId ?? null,
          browserSessionId: input.browserSessionId ?? null,
          activeTabId: input.activeTabId ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          requestId: input.requestId ?? crypto.randomUUID(),
          traceId: input.traceId ?? crypto.randomUUID(),
          modelProvider: input.modelProvider ?? null,
          modelName: input.modelName ?? null,
          createdAt: now,
        })
        .run()
    } catch (error) {
      // UNIQUE(initiator_id, idempotency_key) raced us — return the winner.
      if (input.idempotencyKey && isUniqueViolation(error)) {
        const existing = this.db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.initiatorId, input.initiatorId),
              eq(runs.idempotencyKey, input.idempotencyKey),
            ),
          )
          .get()
        if (existing) return { run: existing, deduplicated: true }
      }
      throw error
    }

    this.audit.append({
      runId: id,
      threadId: input.threadId,
      spaceId: projectId,
      requestId: input.requestId,
      traceId: input.traceId,
      eventType: 'run_created',
      actorType: INITIATOR_TO_ACTOR[input.initiatorType],
      actorId: input.initiatorId,
      payload: {
        trigger: input.trigger,
        policyId: input.policyId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      },
      tenantId,
      createdAt: now,
    })

    const run = this.get(id, tenantId)
    return { run, deduplicated: false }
  }

  get(id: string, tenantId: string = LOCAL_TENANT_ID) {
    const row = this.db.select().from(runs).where(eq(runs.id, id)).get()
    if (!row || row.tenantId !== tenantId) {
      throw new NotFoundError('run', id)
    }
    return row
  }

  getDetail(id: string, tenantId: string = LOCAL_TENANT_ID) {
    const run = this.get(id, tenantId)
    return {
      run,
      auditEvents: this.audit.listForRun(id),
      messages: new ThreadsService(this.db).listMessagesForRun(id, tenantId),
    }
  }

  listForThread(threadId: string, tenantId: string = LOCAL_TENANT_ID) {
    new ThreadsService(this.db).get(threadId, tenantId)
    return this.db
      .select()
      .from(runs)
      .where(eq(runs.threadId, threadId))
      .orderBy(runs.createdAt)
      .all()
      .filter((row) => row.tenantId === tenantId)
  }

  /** Validated status transition with terminal-state immutability. */
  transition(id: string, input: TransitionInput, tenantId?: string) {
    const tid = tenantId ?? LOCAL_TENANT_ID
    const run = this.get(id, tid)
    const from = run.status as RunStatus

    if (TERMINAL_RUN_STATUSES.includes(from)) {
      throw new TerminalStateError(id, from)
    }
    if (!ALLOWED_TRANSITIONS[from].includes(input.to)) {
      throw new ConflictError(
        `Run ${id} cannot transition from "${from}" to "${input.to}"`,
        'invalid_run_transition',
      )
    }

    const now = Date.now()
    const patch: Partial<typeof runs.$inferInsert> = { status: input.to }
    if (input.to === 'running' && !run.startedAt) patch.startedAt = now
    if (TERMINAL_RUN_STATUSES.includes(input.to)) {
      patch.finishedAt = now
      if (input.errorCode !== undefined) patch.errorCode = input.errorCode
      if (input.errorDetail !== undefined) patch.errorDetail = input.errorDetail
    }
    this.db.update(runs).set(patch).where(eq(runs.id, id)).run()

    const eventType = TRANSITION_AUDIT_EVENTS[input.to]
    if (eventType) {
      this.audit.append({
        runId: id,
        threadId: run.threadId,
        spaceId: run.spaceId,
        requestId: run.requestId,
        traceId: run.traceId,
        eventType,
        actorType: input.actorType ?? 'system',
        actorId: input.actorId ?? null,
        payload: {
          from,
          to: input.to,
          ...(input.errorCode ? { errorCode: input.errorCode } : {}),
          ...(input.errorDetail ? { errorDetail: input.errorDetail } : {}),
        },
        tenantId: tid,
        createdAt: now,
      })
    }
    return this.get(id, tid)
  }

  /**
   * Explicit retry: a NEW run linked via retry_of_run_id with
   * attempt_number+1. Only terminal runs are retryable, and the retry must
   * be requested deliberately (human review) — never auto-replayed.
   */
  retry(
    id: string,
    actor: { actorType: AuditActorType; actorId?: string | null },
    tenantId: string = LOCAL_TENANT_ID,
  ) {
    const original = this.get(id, tenantId)
    if (!TERMINAL_RUN_STATUSES.includes(original.status as RunStatus)) {
      throw new ConflictError(
        `Run ${id} is "${original.status}"; only terminal runs can be retried`,
        'run_not_terminal',
      )
    }

    const created = this.create({
      threadId: original.threadId,
      trigger: original.trigger as RunTrigger,
      initiatorType: original.initiatorType as RunInitiatorType,
      initiatorId: original.initiatorId,
      projectId: original.spaceId,
      policyId: original.policyId,
      handoffId: original.handoffId,
      browserSessionId: original.browserSessionId,
      activeTabId: original.activeTabId,
      // A retry is a NEW run: it must not dedupe on the original key.
      idempotencyKey: null,
      modelProvider: original.modelProvider,
      modelName: original.modelName,
      tenantId,
    })

    const now = Date.now()
    this.db
      .update(runs)
      .set({
        retryOfRunId: original.id,
        attemptNumber: original.attemptNumber + 1,
      })
      .where(eq(runs.id, created.run.id))
      .run()

    this.audit.append({
      runId: original.id,
      threadId: original.threadId,
      spaceId: original.spaceId,
      eventType: 'run_retried',
      actorType: actor.actorType,
      actorId: actor.actorId ?? null,
      payload: { retryRunId: created.run.id },
      tenantId,
      createdAt: now,
    })

    return {
      run: this.get(created.run.id, tenantId),
      retryOf: original.id,
    }
  }

  /**
   * Server-restart recovery. MUST run in one transaction before the server
   * accepts work: every non-terminal run reaches an explicit safe terminal
   * state with an audit event; nothing is silently resumed or replayed.
   */
  recoverAfterRestart(now: number = Date.now()) {
    return this.db.transaction((tx) => {
      const active = tx
        .select()
        .from(runs)
        .where(inArray(runs.status, ['running', 'awaiting_approval', 'queued']))
        .all()

      let failed = 0
      let cancelled = 0
      for (const run of active) {
        const wasRunning = run.status === 'running'
        const to = wasRunning ? 'failed' : 'cancelled'
        const errorCode =
          run.status === 'awaiting_approval'
            ? 'approval_interrupted_by_restart'
            : 'server_restarted'

        tx.update(runs)
          .set({
            status: to,
            errorCode,
            finishedAt: now,
          })
          .where(eq(runs.id, run.id))
          .run()

        this.audit.append(
          {
            runId: run.id,
            threadId: run.threadId,
            spaceId: run.spaceId,
            requestId: run.requestId,
            traceId: run.traceId,
            eventType: wasRunning ? 'run_failed' : 'run_cancelled',
            actorType: 'system',
            payload: { previousStatus: run.status, reason: errorCode },
            tenantId: run.tenantId,
            createdAt: now,
          },
          tx as DbOrTx,
        )
        if (wasRunning) failed++
        else cancelled++
      }

      const runIds = active.map((run) => run.id)
      if (runIds.length > 0) {
        tx.update(pendingApprovals)
          .set({ status: 'cancelled', decidedAt: now, decidedBy: 'system' })
          .where(
            and(
              eq(pendingApprovals.status, 'pending'),
              inArray(pendingApprovals.runId, runIds),
            ),
          )
          .run()
      }

      return { recovered: active.length, failed, cancelled }
    })
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Error && /UNIQUE constraint failed/.test(error.message)
  )
}

/** Total runs currently in a non-terminal state (health/tests). */
export function countActiveRuns(db: BrowserOsDatabase = getDb()): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(runs)
    .where(inArray(runs.status, ['queued', 'running', 'awaiting_approval']))
    .get()
  return row?.count ?? 0
}
