/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../src/lib/db'
import { LOCAL_TENANT_ID } from '../../src/lib/db/client'
import { pendingApprovals } from '../../src/lib/db/schema'
import {
  ConflictError,
  NotFoundError,
  TerminalStateError,
} from '../../src/services/errors'
import { ProjectsService } from '../../src/services/projects-service'
import { RunsService } from '../../src/services/runs-service'
import { ThreadsService } from '../../src/services/threads-service'
import { removeTempDirWithRetries } from '../__helpers__/fs'

const tempDirs: string[] = []
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravager-runs-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  closeDb()
  const dirs = tempDirs.splice(0, tempDirs.length)
  await Promise.all(dirs.map((dir) => removeTempDirWithRetries(dir)))
})

function setup() {
  const handle = initializeDb({ dbPath: join(mkTempDir(), 'test.sqlite') })
  const projects = new ProjectsService(handle.db)
  const threads = new ThreadsService(handle.db)
  const runs = new RunsService(handle.db)
  const project = projects.create({ name: 'Test Project' })
  const thread = threads.create({ projectId: project.id, title: 't' })
  return { handle, projects, threads, runs, project, thread }
}

const BASE_RUN_INPUT = {
  trigger: 'panel' as const,
  initiatorType: 'panel' as const,
  initiatorId: 'operator-1',
}

describe('run creation', () => {
  it('creates a queued durable run with a run_created audit event', () => {
    const { runs, thread } = setup()
    const { run, deduplicated } = runs.create({
      ...BASE_RUN_INPUT,
      threadId: thread.id,
    })
    expect(deduplicated).toBe(false)
    expect(run.status).toBe('queued')
    expect(run.attemptNumber).toBe(1)
    expect(run.tenantId).toBe(LOCAL_TENANT_ID)
    expect(run.spaceId).toBe(thread.spaceId)

    const detail = runs.getDetail(run.id)
    expect(detail.auditEvents).toHaveLength(1)
    expect(detail.auditEvents[0].eventType).toBe('run_created')
    expect(detail.auditEvents[0].sequenceNo).toBe(1)
  })

  it('rejects a run for a nonexistent thread', () => {
    const { runs } = setup()
    expect(() =>
      runs.create({ ...BASE_RUN_INPUT, threadId: 'no-such-thread' }),
    ).toThrow(NotFoundError)
  })

  it('dedupes on (initiatorId, idempotencyKey)', () => {
    const { runs, thread } = setup()
    const first = runs.create({
      ...BASE_RUN_INPUT,
      threadId: thread.id,
      idempotencyKey: 'n8n-exec-1',
    })
    const second = runs.create({
      ...BASE_RUN_INPUT,
      threadId: thread.id,
      idempotencyKey: 'n8n-exec-1',
    })
    expect(second.deduplicated).toBe(true)
    expect(second.run.id).toBe(first.run.id)

    const third = runs.create({
      ...BASE_RUN_INPUT,
      threadId: thread.id,
      idempotencyKey: 'n8n-exec-2',
    })
    expect(third.deduplicated).toBe(false)
    expect(third.run.id).not.toBe(first.run.id)
  })
})

describe('run transitions', () => {
  it('walks queued→running→succeeded with timestamps and ordered events', () => {
    const { runs, thread } = setup()
    const { run } = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id })

    const started = runs.transition(run.id, { to: 'running' })
    expect(started.status).toBe('running')
    expect(started.startedAt).not.toBeNull()

    const done = runs.transition(run.id, { to: 'succeeded' })
    expect(done.status).toBe('succeeded')
    expect(done.finishedAt).not.toBeNull()

    const events = runs.getDetail(run.id).auditEvents
    expect(events.map((e) => e.eventType)).toEqual([
      'run_created',
      'run_started',
      'run_succeeded',
    ])
    expect(events.map((e) => e.sequenceNo)).toEqual([1, 2, 3])
  })

  it('rejects invalid transitions', () => {
    const { runs, thread } = setup()
    const { run } = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id })
    expect(() => runs.transition(run.id, { to: 'succeeded' })).toThrow(
      ConflictError,
    )
  })

  it('terminal states are immutable', () => {
    const { runs, thread } = setup()
    const { run } = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id })
    runs.transition(run.id, { to: 'running' })
    runs.transition(run.id, { to: 'failed', errorCode: 'boom' })
    expect(() => runs.transition(run.id, { to: 'running' })).toThrow(
      TerminalStateError,
    )
    expect(() => runs.transition(run.id, { to: 'succeeded' })).toThrow(
      TerminalStateError,
    )
  })

  it('records error code/detail on failure', () => {
    const { runs, thread } = setup()
    const { run } = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id })
    runs.transition(run.id, { to: 'running' })
    const failed = runs.transition(run.id, {
      to: 'failed',
      errorCode: 'browser_disconnected',
      errorDetail: 'CDP socket closed',
    })
    expect(failed.errorCode).toBe('browser_disconnected')
    expect(failed.errorDetail).toBe('CDP socket closed')
  })
})

describe('explicit retry', () => {
  it('creates a NEW linked run with attempt_number+1 and run_retried audit', () => {
    const { runs, thread } = setup()
    const { run } = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id })
    runs.transition(run.id, { to: 'running' })
    runs.transition(run.id, { to: 'failed', errorCode: 'server_restarted' })

    const { run: retryRun, retryOf } = runs.retry(run.id, {
      actorType: 'operator',
      actorId: 'george',
    })
    expect(retryOf).toBe(run.id)
    expect(retryRun.id).not.toBe(run.id)
    expect(retryRun.retryOfRunId).toBe(run.id)
    expect(retryRun.attemptNumber).toBe(2)
    expect(retryRun.status).toBe('queued')

    const events = runs.getDetail(run.id).auditEvents
    expect(events.map((e) => e.eventType)).toContain('run_retried')

    // Second retry chains from the first retry's terminal state.
    runs.transition(retryRun.id, { to: 'running' })
    runs.transition(retryRun.id, { to: 'cancelled' })
    const { run: retry2 } = runs.retry(retryRun.id, {
      actorType: 'operator',
    })
    expect(retry2.attemptNumber).toBe(3)
    expect(retry2.retryOfRunId).toBe(retryRun.id)
  })

  it('refuses to retry a non-terminal run', () => {
    const { runs, thread } = setup()
    const { run } = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id })
    runs.transition(run.id, { to: 'running' })
    expect(() => runs.retry(run.id, { actorType: 'operator' })).toThrow(
      ConflictError,
    )
  })
})

describe('restart recovery', () => {
  it('persists the full run history across a server restart (reopen)', () => {
    const dbPath = join(mkTempDir(), 'restart.sqlite')

    // Boot 1: complete a run with citations.
    let handle = initializeDb({ dbPath })
    let threads = new ThreadsService(handle.db)
    let runs = new RunsService(handle.db)
    const project = new ProjectsService(handle.db).create({ name: 'P' })
    const thread = threads.create({ projectId: project.id })
    const run = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id }).run
    runs.transition(run.id, { to: 'running' })
    threads.appendMessage({
      threadId: thread.id,
      runId: run.id,
      role: 'assistant',
      parts: [{ type: 'text', text: 'done' }],
      citations: [{ title: 'Doc', url: 'https://example.com/x' }],
    })
    runs.transition(run.id, { to: 'succeeded' })
    closeDb()

    // Boot 2: everything is still there; recovery leaves terminal runs alone.
    handle = initializeDb({ dbPath })
    threads = new ThreadsService(handle.db)
    runs = new RunsService(handle.db)

    const detail = runs.getDetail(run.id)
    expect(detail.run.status).toBe('succeeded')
    expect(detail.auditEvents.map((e) => e.eventType)).toEqual([
      'run_created',
      'run_started',
      'run_succeeded',
    ])
    expect(detail.messages).toHaveLength(1)
    expect(JSON.parse(detail.messages[0].citationsJson as string)).toHaveLength(
      1,
    )
    expect(threads.get(thread.id).title).not.toBeUndefined()
    expect(runs.recoverAfterRestart().recovered).toBe(0)
  })

  it('moves every non-terminal run to an explicit safe terminal state atomically', () => {
    const { handle, runs, thread } = setup()

    const queued = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id }).run
    const running = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id }).run
    runs.transition(running.id, { to: 'running' })
    const waiting = runs.create({ ...BASE_RUN_INPUT, threadId: thread.id }).run
    runs.transition(waiting.id, { to: 'running' })
    runs.transition(waiting.id, { to: 'awaiting_approval' })
    const succeeded = runs.create({
      ...BASE_RUN_INPUT,
      threadId: thread.id,
    }).run
    runs.transition(succeeded.id, { to: 'running' })
    runs.transition(succeeded.id, { to: 'succeeded' })

    // A pending approval attached to the awaiting_approval run.
    const approvalId = crypto.randomUUID()
    handle.db
      .insert(pendingApprovals)
      .values({
        id: approvalId,
        tenantId: LOCAL_TENANT_ID,
        runId: waiting.id,
        threadId: thread.id,
        actionDescription: 'publish draft',
        riskLevel: 'high',
        status: 'pending',
        createdAt: Date.now(),
      })
      .run()

    const report = runs.recoverAfterRestart()
    expect(report).toEqual({ recovered: 3, failed: 1, cancelled: 2 })

    expect(runs.get(queued.id).status).toBe('cancelled')
    expect(runs.get(queued.id).errorCode).toBe('server_restarted')
    expect(runs.get(running.id).status).toBe('failed')
    expect(runs.get(running.id).errorCode).toBe('server_restarted')
    expect(runs.get(waiting.id).status).toBe('cancelled')
    expect(runs.get(waiting.id).errorCode).toBe(
      'approval_interrupted_by_restart',
    )
    // Terminal run untouched.
    expect(runs.get(succeeded.id).status).toBe('succeeded')

    // Pending approval cancelled, never auto-approved.
    const approval = handle.db.select().from(pendingApprovals).get()
    expect(approval?.status).toBe('cancelled')

    // Each recovered run gained an ordered terminal audit event.
    for (const id of [queued.id, running.id, waiting.id]) {
      const events = runs.getDetail(id).auditEvents
      const last = events[events.length - 1]
      expect(['run_failed', 'run_cancelled']).toContain(last.eventType)
      expect(last.sequenceNo).toBe(events.length)
    }

    // Recovery is idempotent: nothing left to recover.
    expect(runs.recoverAfterRestart()).toEqual({
      recovered: 0,
      failed: 0,
      cancelled: 0,
    })
  })
})
