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
import { ConflictError, NotFoundError } from '../../src/services/errors'
import { ProjectsService } from '../../src/services/projects-service'
import { RunsService } from '../../src/services/runs-service'
import { ThreadsService } from '../../src/services/threads-service'
import { removeTempDirWithRetries } from '../__helpers__/fs'

const tempDirs: string[] = []
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravager-threads-test-'))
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
  return {
    handle,
    projects: new ProjectsService(handle.db),
    threads: new ThreadsService(handle.db),
    runs: new RunsService(handle.db),
  }
}

describe('projects service', () => {
  it('creates, gets and lists projects', () => {
    const { projects } = setup()
    const a = projects.create({ name: 'Alpha', instructions: 'be nice' })
    const b = projects.create({ name: 'Beta' })
    expect(a.name).toBe('Alpha')
    expect(projects.get(a.id).instructions).toBe('be nice')
    expect(
      projects
        .list()
        .map((p) => p.name)
        .sort(),
    ).toEqual(['Alpha', 'Beta'])
    expect(() => projects.get(b.id)).not.toThrow()
  })

  it('rejects duplicate project names (project_name_taken)', () => {
    const { projects } = setup()
    projects.create({ name: 'Dup' })
    expect(() => projects.create({ name: 'Dup' })).toThrow(ConflictError)
  })

  it('404s unknown projects', () => {
    const { projects } = setup()
    expect(() => projects.get('nope')).toThrow(NotFoundError)
  })
})

describe('threads service', () => {
  it('creates threads with and without a project and lists them', () => {
    const { projects, threads } = setup()
    const project = projects.create({ name: 'P' })
    const inProject = threads.create({ projectId: project.id, title: 'a' })
    const orphan = threads.create({ title: 'b' })
    expect(inProject.spaceId).toBe(project.id)
    expect(orphan.spaceId).toBeNull()
    expect(threads.list({ projectId: project.id })).toHaveLength(1)
    expect(threads.list()).toHaveLength(2)
  })

  it('rejects thread creation for an unknown project', () => {
    const { threads } = setup()
    expect(() => threads.create({ projectId: 'ghost' })).toThrow(NotFoundError)
  })

  it('appends messages in order and bumps last_message_at', () => {
    const { threads } = setup()
    const thread = threads.create({})
    threads.appendMessage({
      threadId: thread.id,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }],
      createdAt: 1000,
    })
    threads.appendMessage({
      threadId: thread.id,
      role: 'assistant',
      parts: [{ type: 'text', text: 'hi' }],
      citations: [
        {
          title: 'Doc',
          url: 'https://example.com/doc',
          retrievedAt: 1001,
          toolCallId: 'tc1',
        },
      ],
      createdAt: 1001,
    })

    const msgs = threads.listMessages(thread.id)
    expect(msgs).toHaveLength(2)
    expect(msgs[0].role).toBe('user')
    expect(JSON.parse(msgs[1].citationsJson as string)).toHaveLength(1)
    expect(threads.get(thread.id).lastMessageAt).toBe(1001)
  })

  it('verifies run ownership when appending run-scoped messages', () => {
    const { threads, runs } = setup()
    const threadA = threads.create({})
    const threadB = threads.create({})
    const run = runs.create({
      threadId: threadA.id,
      trigger: 'panel',
      initiatorType: 'panel',
      initiatorId: 'op',
    }).run

    expect(() =>
      threads.appendMessage({
        threadId: threadB.id,
        runId: run.id,
        role: 'assistant',
        parts: [],
      }),
    ).toThrow(NotFoundError)
  })

  it('is tenant-scoped on every read', () => {
    const { threads } = setup()
    const thread = threads.create({})
    expect(() => threads.get(thread.id, 'other-tenant')).toThrow(NotFoundError)
    expect(() => threads.listMessages(thread.id, 'other-tenant')).toThrow(
      NotFoundError,
    )
  })
})
