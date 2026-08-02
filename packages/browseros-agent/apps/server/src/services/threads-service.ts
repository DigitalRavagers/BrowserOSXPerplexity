/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Threads + messages. Every server read/write is tenant-scoped and verifies
 * referenced parents belong to the same tenant — a client-supplied parent id
 * is never proof of authorization.
 */

import { desc, eq, sql } from 'drizzle-orm'
import { type BrowserOsDatabase, getDb } from '../lib/db'
import { LOCAL_TENANT_ID } from '../lib/db/client'
import { messages, runs, threads } from '../lib/db/schema'
import { NotFoundError } from './errors'
import { ProjectsService } from './projects-service'

export const MESSAGE_ROLES = ['user', 'assistant', 'system', 'tool'] as const
export type MessageRole = (typeof MESSAGE_ROLES)[number]

export interface CreateThreadInput {
  projectId?: string | null
  title?: string | null
  tenantId?: string
}

export interface AppendMessageInput {
  threadId: string
  runId?: string | null
  role: MessageRole
  parts: unknown
  citations?: unknown
  createdAt?: number
  tenantId?: string
}

export class ThreadsService {
  constructor(private readonly db: BrowserOsDatabase = getDb()) {}

  create(input: CreateThreadInput) {
    const tenantId = input.tenantId ?? LOCAL_TENANT_ID
    if (input.projectId) {
      // Parent must exist in the same tenant.
      new ProjectsService(this.db).get(input.projectId, tenantId)
    }
    const now = Date.now()
    const id = crypto.randomUUID()
    this.db
      .insert(threads)
      .values({
        id,
        tenantId,
        spaceId: input.projectId ?? null,
        title: input.title ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    return this.get(id, tenantId)
  }

  list(filter: { projectId?: string; tenantId?: string } = {}) {
    const tenantId = filter.tenantId ?? LOCAL_TENANT_ID
    const rows = this.db
      .select()
      .from(threads)
      .where(eq(threads.tenantId, tenantId))
      .orderBy(
        sql`${threads.lastMessageAt} DESC NULLS LAST`,
        desc(threads.createdAt),
      )
      .all()
    return filter.projectId
      ? rows.filter((row) => row.spaceId === filter.projectId)
      : rows
  }

  get(id: string, tenantId: string = LOCAL_TENANT_ID) {
    const row = this.db.select().from(threads).where(eq(threads.id, id)).get()
    if (!row || row.tenantId !== tenantId) {
      throw new NotFoundError('thread', id)
    }
    return row
  }

  getWithMessages(id: string, tenantId: string = LOCAL_TENANT_ID) {
    const thread = this.get(id, tenantId)
    return {
      thread,
      messages: this.listMessages(id, tenantId),
    }
  }

  listMessages(threadId: string, tenantId: string = LOCAL_TENANT_ID) {
    this.get(threadId, tenantId)
    return this.db
      .select()
      .from(messages)
      .where(eq(messages.threadId, threadId))
      .orderBy(messages.createdAt)
      .all()
      .filter((row) => row.tenantId === tenantId)
  }

  /** Messages produced by one run, chronological. */
  listMessagesForRun(runId: string, tenantId: string = LOCAL_TENANT_ID) {
    return this.db
      .select()
      .from(messages)
      .where(eq(messages.runId, runId))
      .orderBy(messages.createdAt)
      .all()
      .filter((row) => row.tenantId === tenantId)
  }

  appendMessage(input: AppendMessageInput) {
    const tenantId = input.tenantId ?? LOCAL_TENANT_ID
    this.get(input.threadId, tenantId)

    if (input.runId) {
      const run = this.db
        .select()
        .from(runs)
        .where(eq(runs.id, input.runId))
        .get()
      if (
        !run ||
        run.tenantId !== tenantId ||
        run.threadId !== input.threadId
      ) {
        throw new NotFoundError('run', input.runId)
      }
    }

    const now = Date.now()
    const id = crypto.randomUUID()
    this.db
      .insert(messages)
      .values({
        id,
        tenantId,
        threadId: input.threadId,
        runId: input.runId ?? null,
        role: input.role,
        partsJson: JSON.stringify(input.parts ?? []),
        citationsJson:
          input.citations === undefined
            ? null
            : JSON.stringify(input.citations),
        createdAt: input.createdAt ?? now,
      })
      .run()

    this.db
      .update(threads)
      .set({ lastMessageAt: input.createdAt ?? now, updatedAt: now })
      .where(eq(threads.id, input.threadId))
      .run()

    return this.db.select().from(messages).where(eq(messages.id, id)).get()
  }

  updateTitle(id: string, title: string, tenantId: string = LOCAL_TENANT_ID) {
    this.get(id, tenantId)
    this.db
      .update(threads)
      .set({ title, updatedAt: Date.now() })
      .where(eq(threads.id, id))
      .run()
    return this.get(id, tenantId)
  }
}
