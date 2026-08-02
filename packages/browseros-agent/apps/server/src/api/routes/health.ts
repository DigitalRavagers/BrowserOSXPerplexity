/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Health contract:
 * - GET /healthz — unauthenticated process liveness only. Safe for load
 *   balancers and supervisors; carries no internal state.
 * - GET /health — detailed report { db, schema_version, sessions, cdp } for
 *   authorized callers only (loopback socket or trusted extension/app origin).
 *   A failed migration or broken db must never report db ok.
 */

import { Hono } from 'hono'
import type { Browser } from '../../browser/browser'
import { getDbHandle } from '../../lib/db'
import { getSchemaVersion } from '../../lib/db/client'
import { requireTrustedAppOrigin } from '../utils/request-auth'

/** Unauthenticated liveness — no internal state, always the same payload. */
export function createHealthzRoute() {
  return new Hono().get('/', (c) => c.json({ status: 'ok' }))
}

export interface DbHealthReport {
  status: 'ok' | 'error'
  schemaVersion: number
}

/** Live db probe + applied-migration count for the detailed health payload. */
export function buildDbHealthReport(): DbHealthReport {
  try {
    const handle = getDbHandle()
    handle.sqlite.query('SELECT 1').get()
    return { status: 'ok', schemaVersion: getSchemaVersion(handle.sqlite) }
  } catch {
    return { status: 'error', schemaVersion: 0 }
  }
}

interface HealthDeps {
  browser?: Browser
  getSessionCount?: () => number
  getDbReport?: () => DbHealthReport
}

export function createHealthRoute(deps: HealthDeps = {}) {
  const getDbReport = deps.getDbReport ?? buildDbHealthReport

  return new Hono().use('/*', requireTrustedAppOrigin()).get('/', (c) => {
    const db = getDbReport()
    const cdpConnected = deps.browser?.isCdpConnected()
    const degraded = db.status !== 'ok'
    return c.json(
      {
        status: degraded ? 'degraded' : 'ok',
        db: db.status,
        schema_version: db.schemaVersion,
        sessions: { active: deps.getSessionCount?.() ?? 0 },
        ...(cdpConnected === undefined ? {} : { cdpConnected }),
      },
      degraded ? 503 : 200,
    )
  })
}
