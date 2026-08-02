/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Database as BunDatabase } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import * as schema from './schema'

export type BrowserOsDatabase = BunSQLiteDatabase<typeof schema>

export interface DbHandle {
  path: string
  migrationsDir: string
  sqlite: BunDatabase
  db: BrowserOsDatabase
}

export interface OpenDbOptions {
  dbPath: string
  resourcesDir?: string
  migrationsDir?: string
  runMigrations?: boolean
}

const sourceMigrationsDir = fileURLToPath(
  new URL('./migrations', import.meta.url),
)

/** Opens BrowserOS SQLite and applies checked-in Drizzle migrations before callers use the DB. */
export function openBrowserOsDatabase(options: OpenDbOptions): DbHandle {
  const migrationsDir = resolveMigrationsDir(options)
  mkdirSync(dirname(options.dbPath), { recursive: true })

  const sqlite = new BunDatabase(options.dbPath)
  sqlite.exec('PRAGMA journal_mode = WAL')
  sqlite.exec('PRAGMA foreign_keys = ON')
  sqlite.exec('PRAGMA busy_timeout = 5000')
  assertForeignKeysEnabled(sqlite)

  const db = drizzle(sqlite, { schema })
  if (options.runMigrations !== false) {
    backupBeforeMigration(options.dbPath, sqlite)
    try {
      migrate(db, { migrationsFolder: migrationsDir })
    } catch (error) {
      // Migration failure is fatal: the process must exit non-zero rather
      // than serve requests against an inconsistent schema.
      sqlite.close()
      throw new Error(
        `Database migration failed (backup retained next to db): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    bootstrapLocalTenant(sqlite)
  }

  return {
    path: options.dbPath,
    migrationsDir,
    sqlite,
    db,
  }
}

export const LOCAL_TENANT_ID = 'local'

function assertForeignKeysEnabled(sqlite: BunDatabase): void {
  const row = sqlite.query('PRAGMA foreign_keys').get() as {
    foreign_keys?: number
  } | null
  if (!row || row.foreign_keys !== 1) {
    sqlite.close()
    throw new Error('PRAGMA foreign_keys is not enabled on this connection')
  }
}

/** Timestamped copy of the db file before any migration runs (skip fresh installs). */
function backupBeforeMigration(dbPath: string, sqlite: BunDatabase): void {
  if (!existsSync(dbPath)) return
  // WAL frames sit outside the main file until a checkpoint — flush first or
  // the backup copy silently misses every uncheckpointed write.
  sqlite.exec('PRAGMA wal_checkpoint(FULL)')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  copyFileSync(dbPath, `${dbPath}.backup-${stamp}`)
}

/** Ensures the single local tenant exists (tenant_id NOT NULL everywhere). */
function bootstrapLocalTenant(sqlite: BunDatabase): void {
  sqlite
    .query(
      'INSERT INTO tenants (id, name, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO NOTHING',
    )
    .run(LOCAL_TENANT_ID, 'Local', Date.now())
}

/** Number of applied Drizzle migrations — exposed as schema_version in /health. */
export function getSchemaVersion(sqlite: BunDatabase): number {
  try {
    const row = sqlite
      .query('SELECT COUNT(*) AS n FROM __drizzle_migrations')
      .get() as { n?: number } | null
    return row?.n ?? 0
  } catch {
    return 0
  }
}

/** Resolves migrations from explicit test paths, packaged resources, or the source tree. */
export function resolveMigrationsDir(
  options: Pick<OpenDbOptions, 'migrationsDir' | 'resourcesDir'> = {},
): string {
  if (options.migrationsDir) {
    if (existsSync(options.migrationsDir)) return options.migrationsDir
    throw new Error(
      `Drizzle migrations directory not found. Checked: ${options.migrationsDir}`,
    )
  }

  const candidates = [
    options.resourcesDir
      ? join(options.resourcesDir, 'db', 'migrations')
      : null,
    sourceMigrationsDir,
  ].filter((candidate): candidate is string => Boolean(candidate))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  throw new Error(
    `Drizzle migrations directory not found. Checked: ${candidates.join(', ')}`,
  )
}
