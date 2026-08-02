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
 */
export async function removeTempDirWithRetries(
  dir: string,
  attempts = 50,
  delayMs = 100,
): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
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
