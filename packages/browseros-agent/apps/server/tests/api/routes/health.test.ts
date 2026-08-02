/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { requireTrustedOrigin } from '../../../src/api/middleware/require-trusted-origin'
import {
  createHealthRoute,
  createHealthzRoute,
} from '../../../src/api/routes/health'

const TRUSTED_HEADERS = { Origin: 'http://127.0.0.1:9100' }
const EVIL_HEADERS = { Origin: 'https://evil.example' }

describe('/healthz liveness', () => {
  it('returns unauthenticated ok', async () => {
    const route = createHealthzRoute()
    const response = await route.request('/')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })

  it('is reachable even with a disallowed Origin when mounted before global middleware', async () => {
    // Mirrors api/server.ts ordering: /healthz route first, then global trust.
    const app = new Hono()
      .route('/healthz', createHealthzRoute())
      .use('/*', requireTrustedOrigin())
      .get('/health-after', (c) => c.json({ status: 'ok' }))

    const probe = await app.request('/healthz', { headers: EVIL_HEADERS })
    expect(probe.status).toBe(200)

    // Control: the global middleware still guards everything else.
    const guarded = await app.request('/health-after', {
      headers: EVIL_HEADERS,
    })
    expect(guarded.status).toBe(403)
  })
})

describe('/health detail', () => {
  it('reports db, schema_version and sessions to authorized callers', async () => {
    const route = createHealthRoute({
      getSessionCount: () => 3,
      getDbReport: () => ({ status: 'ok', schemaVersion: 4 }),
    })
    const response = await route.request('/', { headers: TRUSTED_HEADERS })
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body.status).toBe('ok')
    expect(body.db).toBe('ok')
    expect(body.schema_version).toBe(4)
    expect(body.sessions).toEqual({ active: 3 })
  })

  it('never reports db ok when the db probe fails', async () => {
    const route = createHealthRoute({
      getDbReport: () => ({ status: 'error', schemaVersion: 0 }),
    })
    const response = await route.request('/', { headers: TRUSTED_HEADERS })
    expect(response.status).toBe(503)
    const body = (await response.json()) as Record<string, unknown>
    expect(body.status).toBe('degraded')
    expect(body.db).toBe('error')
  })

  it('rejects callers without a trusted origin or loopback socket', async () => {
    const route = createHealthRoute()
    // No Origin header and no Bun server binding in a bare route test —
    // isLocalhostRequest cannot be proven, so the caller must be denied.
    const response = await route.request('/')
    expect(response.status).toBe(403)
  })

  it('rejects a disallowed Origin', async () => {
    const route = createHealthRoute()
    const response = await route.request('/', { headers: EVIL_HEADERS })
    expect(response.status).toBe(403)
  })
})
