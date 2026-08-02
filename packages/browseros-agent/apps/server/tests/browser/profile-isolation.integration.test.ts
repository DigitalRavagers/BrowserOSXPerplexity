/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Integration proof for the dedicated-profile boundary: two real Chromium
 * instances with separate --user-data-dir profiles. The "personal" instance
 * holds a sentinel cookie; the "ravager-default" instance must never see it,
 * must never expose the personal instance's targets, and the attach-time
 * profile guard must accept only the dedicated profile.
 *
 * Requires a Chromium-family binary (RAVAGER_TEST_BROWSER_PATH,
 * BROWSEROS_BINARY, or an installed Chrome/Edge). Skips when none is found.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpBackend } from '../../src/browser/backends/cdp'
import {
  ProfileIsolationError,
  verifyAttachedBrowserProfile,
} from '../../src/browser/profile-guard'
import { removeTempDirWithRetries } from '../__helpers__/fs'

const SENTINEL_ORIGIN = 'http://sentinel.ravager-test.local'
const SENTINEL_COOKIE = 'ravager_sentinel'
const PERSONAL_MARKER = '/personal-profile-marker-page'
const RAVAGER_MARKER = '/ravager-profile-marker-page'

function findBrowserBinary(): string | null {
  const fromEnv =
    process.env.RAVAGER_TEST_BROWSER_PATH ?? process.env.BROWSEROS_BINARY
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          join(
            process.env.LOCALAPPDATA ?? '',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/BrowserOS.app/Contents/MacOS/BrowserOS',
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
          ]

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'object') {
        const port = (address as { port: number }).port
        server.close(() => resolve(port))
      } else {
        server.close(() => reject(new Error('No port assigned')))
      }
    })
  })
}

interface LaunchedBrowser {
  process: ChildProcess
  cdpPort: number
  userDataDir: string
}

async function launchBrowser(
  binaryPath: string,
  userDataDir: string,
  cdpPort: number,
): Promise<LaunchedBrowser> {
  const child = spawn(
    binaryPath,
    [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-gpu',
      '--headless=new',
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${cdpPort}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, {
        signal: AbortSignal.timeout(1000),
      })
      if (response.ok) break
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`Browser CDP did not come up on port ${cdpPort}`)
    }
    await Bun.sleep(250)
  }

  return { process: child, cdpPort, userDataDir }
}

async function attachToNewPage(
  cdp: CdpBackend,
  url: string,
): Promise<{ targetId: string; sessionId: string }> {
  const target = (await cdp.Target.createTarget({ url })) as {
    targetId: string
  }
  const attached = (await cdp.Target.attachToTarget({
    targetId: target.targetId,
    flatten: true,
  })) as { sessionId: string }
  return { targetId: target.targetId, sessionId: attached.sessionId }
}

/** Target URLs lag behind createTarget while navigation commits — poll. */
async function waitForTargetUrl(
  cdp: CdpBackend,
  url: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const targets = await cdp.getTargets()
    if (targets.some((t) => t.url === url)) return
    await Bun.sleep(200)
  }
  throw new Error(`Target with URL ${url} did not appear within ${timeoutMs}ms`)
}

const binary = findBrowserBinary()
const describeIfBinary = binary ? describe : describe.skip

describeIfBinary(
  'dedicated profile isolation (two real browser instances)',
  () => {
    let personal: LaunchedBrowser
    let ravager: LaunchedBrowser
    let personalCdp: CdpBackend
    let ravagerCdp: CdpBackend
    let markerServer: ReturnType<typeof createHttpServer>
    let personalPageUrl: string
    let ravagerPageUrl: string
    const tempDirs: string[] = []

    beforeAll(async () => {
      const personalDir = mkdtempSync(join(tmpdir(), 'ravager-personal-'))
      const ravagerDir = mkdtempSync(
        join(tmpdir(), 'ravager-default-profile-test-'),
      )
      tempDirs.push(personalDir, ravagerDir)

      const [personalPort, ravagerPort, markerPort] = await Promise.all([
        getFreePort(),
        getFreePort(),
        getFreePort(),
      ])

      // Resolvable local origin so created targets keep their marker URLs.
      // Must be 200 + body: a 204 leaves a new tab's document URL empty.
      markerServer = createHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ravager-test-marker')
      })
      await new Promise<void>((resolveListen) =>
        markerServer.listen(markerPort, '127.0.0.1', resolveListen),
      )
      personalPageUrl = `http://127.0.0.1:${markerPort}${PERSONAL_MARKER}`
      ravagerPageUrl = `http://127.0.0.1:${markerPort}${RAVAGER_MARKER}`

      personal = await launchBrowser(
        binary as string,
        personalDir,
        personalPort,
      )
      ravager = await launchBrowser(binary as string, ravagerDir, ravagerPort)

      personalCdp = new CdpBackend({
        port: personalPort,
        exitOnReconnectFailure: false,
      })
      ravagerCdp = new CdpBackend({
        port: ravagerPort,
        exitOnReconnectFailure: false,
      })
      await personalCdp.connect()
      await ravagerCdp.connect()
    }, 90_000)

    afterAll(async () => {
      await personalCdp?.disconnect()
      await ravagerCdp?.disconnect()
      personal?.process.kill()
      ravager?.process.kill()
      markerServer?.close()
      await Bun.sleep(500)
      const dirs = tempDirs.splice(0, tempDirs.length)
      await Promise.all(dirs.map((dir) => removeTempDirWithRetries(dir)))
    })

    it('sentinel cookie set in the personal profile is invisible to ravager-default', async () => {
      const personalPage = await attachToNewPage(personalCdp, 'about:blank')
      const personalSession = personalCdp.session(personalPage.sessionId)
      await personalSession.Network.setCookie({
        name: SENTINEL_COOKIE,
        value: 'personal-profile-only',
        url: SENTINEL_ORIGIN,
      })

      const personalCookies = (await personalSession.Network.getCookies({
        urls: [SENTINEL_ORIGIN],
      })) as { cookies: { name: string }[] }
      expect(
        personalCookies.cookies.some((c) => c.name === SENTINEL_COOKIE),
      ).toBe(true)

      const ravagerPage = await attachToNewPage(ravagerCdp, 'about:blank')
      const ravagerSession = ravagerCdp.session(ravagerPage.sessionId)
      const ravagerCookies = (await ravagerSession.Network.getCookies({
        urls: [SENTINEL_ORIGIN],
      })) as { cookies: { name: string }[] }
      expect(
        ravagerCookies.cookies.some((c) => c.name === SENTINEL_COOKIE),
      ).toBe(false)
    }, 30_000)

    it('target discovery on the ravager profile never exposes personal-profile targets', async () => {
      await attachToNewPage(personalCdp, personalPageUrl)
      await attachToNewPage(ravagerCdp, ravagerPageUrl)
      await waitForTargetUrl(personalCdp, personalPageUrl)
      await waitForTargetUrl(ravagerCdp, ravagerPageUrl)

      const ravagerTargets = await ravagerCdp.getTargets()
      const ravagerUrls = ravagerTargets.map((t) => t.url)
      expect(ravagerUrls).toContain(ravagerPageUrl)
      expect(ravagerUrls).not.toContain(personalPageUrl)

      const personalTargets = await personalCdp.getTargets()
      expect(personalTargets.map((t) => t.url)).toContain(personalPageUrl)
    }, 30_000)

    it('profile guard accepts the ravager-default instance', async () => {
      const result = await verifyAttachedBrowserProfile(
        ravagerCdp,
        ravager.userDataDir,
        { cdpPort: ravager.cdpPort },
      )
      expect(result.profileDir).toBe(ravager.userDataDir)
    }, 30_000)

    it('profile guard fails closed against the personal instance', async () => {
      await expect(
        verifyAttachedBrowserProfile(personalCdp, ravager.userDataDir, {
          cdpPort: personal.cdpPort,
        }),
      ).rejects.toThrow(ProfileIsolationError)
    }, 30_000)

    it('the two profile directories are distinct on disk', () => {
      expect(personal.userDataDir).not.toBe(ravager.userDataDir)
      expect(existsSync(personal.userDataDir)).toBe(true)
      expect(existsSync(ravager.userDataDir)).toBe(true)
    })
  },
)
