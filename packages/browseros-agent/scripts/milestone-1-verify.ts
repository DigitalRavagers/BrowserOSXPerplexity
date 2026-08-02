/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Foundation Milestone 1 acceptance proof (PRD "First milestone"):
 * start the control-plane stack with ONE dedicated Ravager browser profile,
 * create a Project and a chat, persist a completed run with citations and an
 * export, restart the server, and confirm the thread, run history, audit
 * trail, export, and browser profile remain recoverable.
 *
 * Run from packages/browseros-agent:  bun scripts/milestone-1-verify.ts
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER_DIR = fileURLToPath(new URL('../apps/server', import.meta.url))
const SERVER_ENTRY = join(SERVER_DIR, 'src', 'index.ts')
const BUN = process.execPath // the running bun binary

const results: { step: string; ok: boolean; detail?: string }[] = []
function check(step: string, condition: boolean, detail = '') {
  results.push({ step, ok: condition, detail })
  console.log(
    `${condition ? 'PASS' : 'FAIL'}  ${step}${detail ? ` — ${detail}` : ''}`,
  )
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

function findBrowserBinary(): string {
  const candidates = [
    process.env.RAVAGER_TEST_BROWSER_PATH,
    process.env.BROWSEROS_BINARY,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/BrowserOS.app/Contents/MacOS/BrowserOS',
    '/usr/bin/chromium',
  ].filter((c): c is string => Boolean(c))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('No Chromium-family binary found for the milestone proof')
}

async function waitFor(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) })
      if (res.ok) return true
    } catch {
      // not up yet
    }
    await Bun.sleep(300)
  }
  return false
}

async function waitForExit(
  proc: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<void> {
  const early = new Promise<void>((resolve) =>
    proc.once('exit', () => resolve()),
  )
  const timeout = Bun.sleep(timeoutMs)
  await Promise.race([early, timeout])
}

async function api(
  base: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
) {
  // No Origin header: the global trust middleware passes origin-less requests,
  // and route-level checks fall back to proving the loopback socket instead.
  const res = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: res.status, body: json as Record<string, any> }
}

async function bootServer(
  env: NodeJS.ProcessEnv,
  cdpPort: number,
  serverPort: number,
) {
  const proc = spawn(
    BUN,
    [
      SERVER_ENTRY,
      '--cdp-port',
      String(cdpPort),
      '--server-port',
      String(serverPort),
    ],
    {
      env: { ...process.env, ...env },
      cwd: SERVER_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let logTail = ''
  proc.stdout?.on('data', (d) => {
    logTail = `${logTail}${d}`.slice(-4000)
  })
  proc.stderr?.on('data', (d) => {
    logTail = `${logTail}${d}`.slice(-4000)
  })
  return { proc, getLog: () => logTail }
}

const workDir = mkdtempSync(join(tmpdir(), 'ravager-milestone1-'))
const browserosDir = join(workDir, 'browseros-home')
const profileDir = join(workDir, 'profiles', 'ravager-default')

let browserProc: ReturnType<typeof spawn> | null = null
let server1: Awaited<ReturnType<typeof bootServer>> | null = null
let server2: Awaited<ReturnType<typeof bootServer>> | null = null

try {
  // ── 1. Dedicated Ravager browser profile (never the personal profile) ──
  const binary = findBrowserBinary()
  const cdpPort = await freePort()
  const serverPort = await freePort()

  browserProc = spawn(
    binary,
    [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  const cdpUp = await waitFor(
    `http://127.0.0.1:${cdpPort}/json/version`,
    30_000,
  )
  check('dedicated ravager-default profile browser is up', cdpUp, profileDir)

  const env = {
    BROWSEROS_DIR: browserosDir,
    RAVAGER_PROFILE_DIR: profileDir,
  }
  const base = `http://127.0.0.1:${serverPort}`

  // ── 2. Boot 1: control plane attaches to the dedicated profile ──
  server1 = await bootServer(env, cdpPort, serverPort)
  const healthzUp = await waitFor(`${base}/healthz`, 45_000)
  check('server boot 1 passed the profile guard + is alive', healthzUp)
  if (!healthzUp) {
    console.log(server1.getLog())
    throw new Error('server 1 did not start')
  }

  const health = await api(base, '/health')
  check(
    'health detail reports db ok with schema_version',
    health.status === 200 &&
      health.body.db === 'ok' &&
      health.body.schema_version >= 1,
    `schema_version=${health.body.schema_version}`,
  )

  // ── 3. Create a Project and a chat ──
  const project = await api(base, '/projects', {
    method: 'POST',
    body: { name: 'Milestone Project' },
  })
  check('project created', project.status === 201)
  const thread = await api(base, '/threads', {
    method: 'POST',
    body: { projectId: project.body.project.id },
  })
  check('chat thread created in project', thread.status === 201)
  const threadId = thread.body.thread.id

  // ── 4. Persist a completed run with citations ──
  const run = await api(base, '/runs', {
    method: 'POST',
    body: {
      threadId,
      trigger: 'panel',
      initiatorType: 'panel',
      initiatorId: 'george',
    },
  })
  const runId = run.body.run.id
  await api(base, `/runs/${runId}/transition`, {
    method: 'POST',
    body: { to: 'running', actorType: 'operator' },
  })
  await api(base, `/runs/${runId}/messages`, {
    method: 'POST',
    body: {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Milestone answer with a citation [1].' }],
      citations: [
        {
          title: 'Milestone Source',
          url: 'https://example.com/milestone',
          excerpt: 'proof',
          retrievedAt: 1780000000000,
          toolCallId: 'tc-milestone',
        },
      ],
    },
  })
  await api(base, `/runs/${runId}/transition`, {
    method: 'POST',
    body: { to: 'succeeded', actorType: 'operator' },
  })
  const runDetail1 = await api(base, `/runs/${runId}`)
  check(
    'run completed with ordered audit timeline',
    runDetail1.body.run.status === 'succeeded' &&
      runDetail1.body.auditEvents.map((e: any) => e.eventType).join(',') ===
        'run_created,run_started,run_succeeded',
  )

  // A second run (Hermes) left ACTIVE — restart must terminate it safely.
  const run2 = await api(base, '/runs', {
    method: 'POST',
    body: {
      threadId,
      trigger: 'hermes',
      initiatorType: 'hermes',
      initiatorId: 'hermes-vps',
    },
  })
  const run2Id = run2.body.run.id
  await api(base, `/runs/${run2Id}/transition`, {
    method: 'POST',
    body: { to: 'running', actorType: 'hermes', actorId: 'hermes-vps' },
  })
  await api(base, `/runs/${run2Id}/messages`, {
    method: 'POST',
    body: {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Hermes mid-flight' }],
    },
  })

  // ── 5. Export before restart ──
  const export1 = await fetch(`${base}/threads/${threadId}/export.md`)
  const export1Text = await export1.text()
  check(
    'export.md contains citations + Partial snapshot before restart',
    export1.status === 200 &&
      export1Text.includes('https://example.com/milestone') &&
      export1Text.includes('Partial snapshot'),
  )

  // ── 6. Kill the server mid-Hermes-run, then restart ──
  server1.proc.kill()
  await waitForExit(server1.proc, 10_000)
  server2 = await bootServer(env, cdpPort, serverPort)
  const healthz2 = await waitFor(`${base}/healthz`, 45_000)
  check('server boot 2 (restart) healthy on same db + profile', healthz2)
  if (!healthz2) {
    console.log(server2.getLog())
    throw new Error('server 2 did not start')
  }

  // ── 7. Everything survives the restart ──
  const threadAfter = await api(base, `/threads/${threadId}`)
  check(
    'thread + messages + citations recoverable after restart',
    threadAfter.status === 200 &&
      threadAfter.body.messages.length === 2 &&
      threadAfter.body.messages[0].citationsJson.includes(
        'example.com/milestone',
      ),
  )

  const runDetail2 = await api(base, `/runs/${runId}`)
  check(
    'completed run history + audit intact after restart',
    runDetail2.body.run.status === 'succeeded' &&
      runDetail2.body.auditEvents.length === 3,
  )

  const run2After = await api(base, `/runs/${run2Id}`)
  check(
    'active Hermes run reached safe terminal state (failed/server_restarted), no silent replay',
    run2After.body.run.status === 'failed' &&
      run2After.body.run.errorCode === 'server_restarted' &&
      run2After.body.auditEvents.some((e: any) => e.eventType === 'run_failed'),
  )

  const export2 = await fetch(`${base}/threads/${threadId}/export.md`)
  const export2Text = await export2.text()
  check(
    'export after restart: same thread, citations, Hermes origin, terminal status',
    export2.status === 200 &&
      export2Text.includes('https://example.com/milestone') &&
      export2Text.includes('Started by Hermes') &&
      export2Text.includes('server_restarted'),
  )

  const pdf = await fetch(`${base}/threads/${threadId}/export.pdf`)
  const pdfBytes = new Uint8Array(await pdf.arrayBuffer())
  check(
    'export.pdf renders real PDF bytes after restart',
    pdf.status === 200 &&
      pdfBytes.length > 1000 &&
      new TextDecoder().decode(pdfBytes.slice(0, 5)) === '%PDF-',
  )

  check(
    'browser profile on disk is the dedicated ravager-default dir',
    existsSync(profileDir) && profileDir.includes('ravager-default'),
    profileDir,
  )
} finally {
  server1?.proc.kill()
  server2?.proc.kill()
  browserProc?.kill()
  await Bun.sleep(1000)
  Bun.gc(true)
  try {
    rmSync(workDir, { recursive: true, force: true })
  } catch {
    console.warn(`cleanup: ${workDir} could not be removed fully`)
  }
}

const failed = results.filter((r) => !r.ok)
console.log(
  `\n${results.length - failed.length}/${results.length} milestone checks passed`,
)
if (failed.length > 0) {
  process.exit(1)
}
console.log('FOUNDATION MILESTONE 1: PASS')
