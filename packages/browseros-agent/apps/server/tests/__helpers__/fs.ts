/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { rm } from 'node:fs/promises'

/**
 * Windows releases SQLite WAL/SHM handles asynchronously after close(); a single
 * rm() of a temp db directory races that release and fails with EBUSY. Retry
 * with real sleeps so test cleanup is deterministic on Windows.
 *
 * bun:sqlite also leaves prepared statements unfinalized until GC, and
 * sqlite3_close() cannot release the file while statements are open — force
 * GC before each attempt so close() actually lets go of the files.
 */
export async function removeTempDirWithRetries(
  dir: string,
  attempts = 50,
  delayMs = 100,
): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    Bun.gc(true)
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      lastError = error
      await Bun.sleep(delayMs)
    }
  }
  throw lastError
}
