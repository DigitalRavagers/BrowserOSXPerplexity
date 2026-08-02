/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Database integrity + restore checks for the durable control-plane DB.
 * restoreFromBackup validates the backup BEFORE it replaces the live file,
 * and validates the restored file after the swap, so a corrupt backup can
 * never silently become the serving database.
 */

import { Database as BunDatabase } from 'bun:sqlite'
import { copyFileSync, existsSync, readdirSync, renameSync } from 'node:fs'
import { basename } from 'node:path'

export interface IntegrityReport {
  ok: boolean
  /** Lines from PRAGMA integrity_check ("ok" when healthy). */
  integrityCheck: string[]
  /** Rows from PRAGMA foreign_key_check (empty when healthy). */
  foreignKeyViolations: unknown[]
}

/** Runs PRAGMA integrity_check + foreign_key_check on an open connection. */
export function verifyDatabaseIntegrity(sqlite: BunDatabase): IntegrityReport {
  const integrityRows = sqlite.query('PRAGMA integrity_check').all() as {
    integrity_check: string
  }[]
  const integrityCheck = integrityRows.map((row) => row.integrity_check)

  // foreign_key_check throws when the schema references a missing table;
  // surface that as a violation line instead of crashing the check.
  let foreignKeyViolations: unknown[] = []
  try {
    foreignKeyViolations = sqlite.query('PRAGMA foreign_key_check').all()
  } catch (error) {
    foreignKeyViolations = [
      `foreign_key_check failed: ${error instanceof Error ? error.message : String(error)}`,
    ]
  }

  const ok =
    integrityCheck.length === 1 &&
    integrityCheck[0] === 'ok' &&
    foreignKeyViolations.length === 0
  return { ok, integrityCheck, foreignKeyViolations }
}

/** Timestamped `.backup-*` files sitting next to the live db, newest first. */
export function listBackups(dbPath: string): string[] {
  const dir = dbPath.slice(0, dbPath.length - basename(dbPath).length) || '.'
  const prefix = `${basename(dbPath)}.backup-`
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((entry) => entry.startsWith(prefix))
    .sort()
    .reverse()
    .map((entry) => `${dir}${dir.endsWith('/') ? '' : '/'}${entry}`)
}

export class RestoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RestoreError'
  }
}

/**
 * Validates `backupPath` (integrity + FK checks on a scratch connection),
 * atomically swaps it into `dbPath`, then re-verifies the restored file.
 * The live file must be closed by the caller before invoking this.
 */
export function restoreFromBackup(
  dbPath: string,
  backupPath: string,
): IntegrityReport {
  if (!existsSync(backupPath)) {
    throw new RestoreError(`Backup file not found: ${backupPath}`)
  }

  // 1. Validate the backup on a scratch connection (never the live handle).
  const probe = new BunDatabase(backupPath, { readonly: true })
  let backupReport: IntegrityReport
  try {
    backupReport = verifyDatabaseIntegrity(probe)
  } catch (error) {
    throw new RestoreError(
      `Backup ${backupPath} is not a readable SQLite database: ${error instanceof Error ? error.message : String(error)}`,
    )
  } finally {
    probe.close()
  }
  if (!backupReport.ok) {
    throw new RestoreError(
      `Backup ${backupPath} failed integrity checks; restore refused: ${JSON.stringify(
        {
          integrityCheck: backupReport.integrityCheck,
          foreignKeyViolations: backupReport.foreignKeyViolations,
        },
      )}`,
    )
  }

  // 2. Swap via a same-directory temp file + rename (atomic on the same volume).
  // bun:sqlite finalizes prepared statements only at GC time, and a closed
  // connection still holds the file until then — force GC so the rename can
  // acquire the name on Windows.
  Bun.gc(true)
  const stagingPath = `${dbPath}.restore-staging`
  copyFileSync(backupPath, stagingPath)
  renameSync(stagingPath, dbPath)

  // 3. Re-verify what is now serving.
  const restored = new BunDatabase(dbPath, { readonly: true })
  try {
    const report = verifyDatabaseIntegrity(restored)
    if (!report.ok) {
      throw new RestoreError(
        `Restored database at ${dbPath} failed post-restore integrity checks`,
      )
    }
    return report
  } finally {
    restored.close()
  }
}
