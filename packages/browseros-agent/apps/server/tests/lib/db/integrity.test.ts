/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Durable data foundation integrity proofs: foreign keys enforced on every
 * connection, tenant bootstrap, RESTRICT/CASCADE deletion semantics,
 * timestamped backup before migration, and backup restore validation.
 */

import { Database as BunDatabase } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { LOCAL_TENANT_ID } from '../../../src/lib/db/client'
import {
  listBackups,
  RestoreError,
  restoreFromBackup,
  verifyDatabaseIntegrity,
} from '../../../src/lib/db/integrity'
import {
  auditEvents,
  messages,
  runs,
  spaces,
  tenants,
  threads,
} from '../../../src/lib/db/schema'
import { removeTempDirWithRetries } from '../../__helpers__/fs'

const OTHER_TENANT_ID = 'other-tenant'

const tempDirs: string[] = []
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravager-db-integrity-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  closeDb()
  const dirs = tempDirs.splice(0, tempDirs.length)
  await Promise.all(dirs.map((dir) => removeTempDirWithRetries(dir)))
})

function seedThread(dbPath = join(mkTempDir(), 'test.sqlite')) {
  const handle = initializeDb({ dbPath })
  const db = handle.db
  const now = Date.now()
  const spaceId = crypto.randomUUID()
  const threadId = crypto.randomUUID()
  db.insert(spaces)
    .values({
      id: spaceId,
      tenantId: LOCAL_TENANT_ID,
      name: `space-${spaceId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  db.insert(threads)
    .values({
      id: threadId,
      tenantId: LOCAL_TENANT_ID,
      spaceId,
      title: 'seed thread',
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return { handle, spaceId, threadId, now }
}

describe('foreign key enforcement', () => {
  it('PRAGMA foreign_keys is ON for every app connection', () => {
    const handle = initializeDb({ dbPath: join(mkTempDir(), 'test.sqlite') })
    const row = handle.sqlite.query('PRAGMA foreign_keys').get() as {
      foreign_keys: number
    }
    expect(row.foreign_keys).toBe(1)
  })

  it('rejects a message for a nonexistent thread', () => {
    const { handle } = seedThread()
    expect(() =>
      handle.db
        .insert(messages)
        .values({
          id: crypto.randomUUID(),
          tenantId: LOCAL_TENANT_ID,
          threadId: crypto.randomUUID(), // does not exist
          role: 'user',
          partsJson: '[]',
          createdAt: Date.now(),
        })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  it('rejects a row whose tenant does not exist (cross-tenant write)', () => {
    const { handle, threadId } = seedThread()
    expect(() =>
      handle.db
        .insert(messages)
        .values({
          id: crypto.randomUUID(),
          tenantId: OTHER_TENANT_ID,
          threadId,
          role: 'user',
          partsJson: '[]',
          createdAt: Date.now(),
        })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  it('rejects deleting a thread that has messages (RESTRICT)', () => {
    const { handle, threadId } = seedThread()
    handle.db
      .insert(messages)
      .values({
        id: crypto.randomUUID(),
        tenantId: LOCAL_TENANT_ID,
        threadId,
        role: 'user',
        partsJson: '[]',
        createdAt: Date.now(),
      })
      .run()

    expect(() =>
      handle.db.delete(threads).where(eq(threads.id, threadId)).run(),
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  it('rejects deleting a thread that has runs and audit events (RESTRICT)', () => {
    const { handle, threadId } = seedThread()
    const runId = crypto.randomUUID()
    handle.db
      .insert(runs)
      .values({
        id: runId,
        tenantId: LOCAL_TENANT_ID,
        threadId,
        trigger: 'panel',
        initiatorType: 'panel',
        initiatorId: 'test-user',
        status: 'succeeded',
        createdAt: Date.now(),
      })
      .run()
    handle.db
      .insert(auditEvents)
      .values({
        id: crypto.randomUUID(),
        tenantId: LOCAL_TENANT_ID,
        runId,
        threadId,
        sequenceNo: 1,
        eventType: 'run_succeeded',
        actorType: 'system',
        createdAt: Date.now(),
      })
      .run()

    expect(() =>
      handle.db.delete(threads).where(eq(threads.id, threadId)).run(),
    ).toThrow(/FOREIGN KEY constraint failed/)
  })
})

describe('tenant bootstrap', () => {
  it('creates the local tenant exactly once and keeps it across reopens', () => {
    const dbPath = join(mkTempDir(), 'test.sqlite')
    let handle = initializeDb({ dbPath })
    const first = handle.db.select().from(tenants).all()
    expect(first).toHaveLength(1)
    expect(first[0].id).toBe(LOCAL_TENANT_ID)
    closeDb()

    handle = initializeDb({ dbPath })
    const second = handle.db.select().from(tenants).all()
    expect(second).toHaveLength(1)
  })

  it('enforces UNIQUE(tenant_id, name) on spaces', () => {
    const { handle } = seedThread()
    const now = Date.now()
    expect(() =>
      handle.db
        .insert(spaces)
        .values({
          id: crypto.randomUUID(),
          tenantId: LOCAL_TENANT_ID,
          name: 'dup-name',
          createdAt: now,
          updatedAt: now,
        })
        .run(),
    ).not.toThrow()
    expect(() =>
      handle.db
        .insert(spaces)
        .values({
          id: crypto.randomUUID(),
          tenantId: LOCAL_TENANT_ID,
          name: 'dup-name',
          createdAt: now,
          updatedAt: now,
        })
        .run(),
    ).toThrow(/UNIQUE constraint failed/)
  })
})

describe('backup before migration', () => {
  it('writes a timestamped, integrity-clean backup next to an existing db', () => {
    const dbPath = join(mkTempDir(), 'test.sqlite')
    initializeDb({ dbPath })
    closeDb()

    // Second open migrates an existing file → backup must appear.
    initializeDb({ dbPath })
    const backups = listBackups(dbPath)
    expect(backups.length).toBeGreaterThan(0)

    const probe = new BunDatabase(backups[0], { readonly: true })
    const report = verifyDatabaseIntegrity(probe)
    probe.close()
    expect(report.ok).toBe(true)
  })
})

describe('database integrity + restore', () => {
  it('verifyDatabaseIntegrity reports ok on a freshly migrated db', () => {
    const handle = initializeDb({ dbPath: join(mkTempDir(), 'test.sqlite') })
    const report = verifyDatabaseIntegrity(handle.sqlite)
    expect(report.ok).toBe(true)
    expect(report.integrityCheck).toEqual(['ok'])
    expect(report.foreignKeyViolations).toEqual([])
  })

  it('restores a valid backup and passes post-restore checks', () => {
    const dir = mkTempDir()
    const dbPath = join(dir, 'live.sqlite')
    const backupPath = join(dir, 'good-backup.sqlite')

    const { threadId } = seedThread(dbPath)
    closeDb()
    copyFileSync(dbPath, backupPath)

    // Damage the live db, then prove restore brings the healthy file back.
    // Bun.gc finalizes prepared statements so Windows lets go of the file.
    Bun.gc(true)
    rmSync(dbPath)
    const report = restoreFromBackup(dbPath, backupPath)
    expect(report.ok).toBe(true)

    const handle = initializeDb({ dbPath, runMigrations: false })
    const rows = handle.db.select().from(threads).all()
    expect(rows.some((row) => row.id === threadId)).toBe(true)
  })

  it('refuses to restore a corrupt backup', () => {
    const dir = mkTempDir()
    const dbPath = join(dir, 'live.sqlite')
    const backupPath = join(dir, 'corrupt.sqlite')
    writeFileSync(backupPath, Buffer.from('not a sqlite database at all'))

    initializeDb({ dbPath })
    closeDb()

    expect(() => restoreFromBackup(dbPath, backupPath)).toThrow(RestoreError)
  })
})
