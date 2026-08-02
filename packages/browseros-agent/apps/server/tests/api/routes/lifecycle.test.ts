/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * End-to-end lifecycle slice over HTTP: create a Project and a chat, persist
 * a completed run with citations, then read back the thread, run history,
 * and ordered audit timeline — exactly what must survive a server restart.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createProjectsRoutes } from '../../../src/api/routes/projects'
import { createRunsRoutes } from '../../../src/api/routes/runs'
import { createThreadsRoutes } from '../../../src/api/routes/threads'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { AuditService } from '../../../src/services/audit-service'
import { ProjectsService } from '../../../src/services/projects-service'
import { RunsService } from '../../../src/services/runs-service'
import { ThreadsService } from '../../../src/services/threads-service'
import { removeTempDirWithRetries } from '../../__helpers__/fs'

const tempDirs: string[] = []
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravager-lifecycle-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  closeDb()
  const dirs = tempDirs.splice(0, tempDirs.length)
  await Promise.all(dirs.map((dir) => removeTempDirWithRetries(dir)))
})

function setupApp() {
  const handle = initializeDb({ dbPath: join(mkTempDir(), 'test.sqlite') })
  const app = new Hono()
    .route('/projects', createProjectsRoutes(new ProjectsService(handle.db)))
    .route(
      '/threads',
      createThreadsRoutes(
        new ThreadsService(handle.db),
        new RunsService(handle.db),
        new AuditService(handle.db),
      ),
    )
    .route(
      '/runs',
      createRunsRoutes(
        new RunsService(handle.db),
        new ThreadsService(handle.db),
      ),
    )
  return { app, handle }
}

async function json(response: Response) {
  return (await response.json()) as Record<string, any>
}

describe('durable lifecycle slice over HTTP', () => {
  it('persists a completed run with citations and an ordered audit timeline', async () => {
    const { app } = setupApp()

    // 1. Create a Project.
    const projectRes = await app.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Research', instructions: 'cite sources' }),
    })
    expect(projectRes.status).toBe(201)
    const { project } = await json(projectRes)

    // Duplicate project name conflicts.
    const dupRes = await app.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Research' }),
    })
    expect(dupRes.status).toBe(409)

    // 2. Create a chat in the Project.
    const threadRes = await app.request('/threads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: project.id }),
    })
    expect(threadRes.status).toBe(201)
    const { thread } = await json(threadRes)

    // 3. Create a run (idempotency-keyed) and drive it to completion.
    const runRes = await app.request('/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        threadId: thread.id,
        trigger: 'panel',
        initiatorType: 'panel',
        initiatorId: 'george',
        idempotencyKey: 'run-1',
      }),
    })
    expect(runRes.status).toBe(201)
    const { run } = await json(runRes)
    expect(run.status).toBe('queued')

    // Same idempotency key returns the same run.
    const dedupeRes = await app.request('/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        threadId: thread.id,
        trigger: 'panel',
        initiatorType: 'panel',
        initiatorId: 'george',
        idempotencyKey: 'run-1',
      }),
    })
    expect(dedupeRes.status).toBe(200)
    expect((await json(dedupeRes)).deduplicated).toBe(true)

    const startRes = await app.request(`/runs/${run.id}/transition`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'running', actorType: 'operator' }),
    })
    expect(startRes.status).toBe(200)

    // Run-scoped assistant message WITH citations.
    const msgRes = await app.request(`/runs/${run.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'assistant',
        parts: [{ type: 'text', text: 'The answer is 42 [1].' }],
        citations: [
          {
            title: 'H2G2',
            url: 'https://example.com/h2g2',
            excerpt: '42',
            retrievedAt: 1700000000000,
            toolCallId: 'search-1',
          },
        ],
      }),
    })
    expect(msgRes.status).toBe(201)

    const doneRes = await app.request(`/runs/${run.id}/transition`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'succeeded', actorType: 'operator' }),
    })
    expect(doneRes.status).toBe(200)

    // Invalid transitions and terminal immutability at the HTTP boundary.
    const invalidRes = await app.request(`/runs/${run.id}/transition`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'running' }),
    })
    expect(invalidRes.status).toBe(409)

    // 4. Read back everything that must survive a restart.
    const threadDetail = await await json(
      await app.request(`/threads/${thread.id}`),
    )
    expect(threadDetail.messages).toHaveLength(1)
    const storedCitations = JSON.parse(threadDetail.messages[0].citationsJson)
    expect(storedCitations[0].url).toBe('https://example.com/h2g2')

    const runDetail = await json(await app.request(`/runs/${run.id}`))
    expect(runDetail.run.status).toBe('succeeded')
    expect(runDetail.auditEvents.map((e: any) => e.eventType)).toEqual([
      'run_created',
      'run_started',
      'run_succeeded',
    ])
    expect(runDetail.auditEvents.map((e: any) => e.sequenceNo)).toEqual([
      1, 2, 3,
    ])

    const threadRuns = await json(
      await app.request(`/threads/${thread.id}/runs`),
    )
    expect(threadRuns.runs).toHaveLength(1)

    const threadAudit = await json(
      await app.request(`/threads/${thread.id}/audit`),
    )
    expect(threadAudit.events.length).toBeGreaterThanOrEqual(3)

    // 5. Retry creates a new linked run.
    const retryRes = await app.request(`/runs/${run.id}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actorType: 'operator' }),
    })
    expect(retryRes.status).toBe(201)
    const retryBody = await json(retryRes)
    expect(retryBody.run.retryOfRunId).toBe(run.id)
    expect(retryBody.run.attemptNumber).toBe(2)

    // 404s.
    expect((await app.request('/threads/ghost')).status).toBe(404)
    expect((await app.request('/runs/ghost')).status).toBe(404)
  })
})
