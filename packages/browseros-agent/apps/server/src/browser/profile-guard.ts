/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Dedicated-profile isolation guard ("ravager-default").
 *
 * Ravager must only ever attach to a browser running its own dedicated
 * profile — never the operator's everyday personal browser profile. Once a
 * remote client can act inside the attached profile, it can act inside every
 * logged-in account there; the dedicated profile bounds that blast radius.
 *
 * The guard fails closed at attach time: after the CDP socket connects, the
 * browser's own command line must prove a deliberate `--user-data-dir` that
 * (a) equals the configured Ravager profile dir and (b) is not nested inside
 * any known personal browser profile root. No flag or a mismatched dir means
 * the server disconnects and refuses to start browser work.
 */

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { getBrowserosDir } from '../lib/browseros-dir'

export const RAVAGER_PROFILE_ID = 'ravager-default'

export class ProfileIsolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfileIsolationError'
  }
}

/** Minimal structural view of the CDP surface the guard needs. */
export interface BrowserCommandLineProbe {
  Browser: {
    getBrowserCommandLine?: () => Promise<{ arguments: string[] }>
  }
}

/** Canonical location of the dedicated Ravager profile. */
export function getRavagerProfileDir(): string {
  const override = process.env.RAVAGER_PROFILE_DIR?.trim()
  if (override) {
    return resolve(override)
  }
  return join(getBrowserosDir(), 'profiles', RAVAGER_PROFILE_ID)
}

/** Well-known personal browser profile roots the Ravager profile must never nest under. */
export function personalProfileRoots(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const roots: string[] = []
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    const roaming = env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    roots.push(
      join(localAppData, 'Google', 'Chrome', 'User Data'),
      join(localAppData, 'Microsoft', 'Edge', 'User Data'),
      join(localAppData, 'Chromium', 'User Data'),
      join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      join(localAppData, 'Vivaldi', 'User Data'),
      join(roaming, 'Opera Software', 'Opera Stable'),
    )
  } else if (platform === 'darwin') {
    const appSupport = join(homedir(), 'Library', 'Application Support')
    roots.push(
      join(appSupport, 'Google', 'Chrome'),
      join(appSupport, 'Microsoft Edge'),
      join(appSupport, 'Chromium'),
      join(appSupport, 'BraveSoftware', 'Brave-Browser'),
    )
  } else {
    const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
    roots.push(
      join(configHome, 'google-chrome'),
      join(configHome, 'chromium'),
      join(configHome, 'microsoft-edge'),
      join(configHome, 'BraveSoftware', 'Brave-Browser'),
    )
  }
  return roots
}

function normalizeForCompare(dir: string, platform: NodeJS.Platform): string {
  let resolved = normalize(dir)
  // Trim trailing separators (but keep filesystem root like "C:\").
  while (resolved.length > 1 && resolved.endsWith(sep)) {
    resolved = resolved.slice(0, -1)
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function realpathOrResolved(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch {
    return resolve(dir)
  }
}

/** True when `dir` equals or nests under `root` (realpath-compared). */
export function isUnderRoot(
  dir: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedDir = normalizeForCompare(realpathOrResolved(dir), platform)
  const normalizedRoot = normalizeForCompare(realpathOrResolved(root), platform)
  return (
    normalizedDir === normalizedRoot ||
    normalizedDir.startsWith(`${normalizedRoot}${sep}`)
  )
}

/**
 * Asserts the candidate Ravager profile dir is not inside a personal browser
 * profile. Throws ProfileIsolationError when it is.
 */
export function assertDedicatedProfileDir(
  dir: string,
  roots: string[] = personalProfileRoots(),
): void {
  if (!isAbsolute(resolve(dir))) {
    throw new ProfileIsolationError(
      `Ravager profile dir must be absolute: ${dir}`,
    )
  }
  for (const root of roots) {
    if (isUnderRoot(dir, root)) {
      throw new ProfileIsolationError(
        `Ravager profile dir "${dir}" is inside a personal browser profile root "${root}". ` +
          'Ravager must use its own dedicated profile directory.',
      )
    }
  }
}

/** Extracts the --user-data-dir value from a browser argv list. */
export function extractUserDataDir(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--user-data-dir' && i + 1 < argv.length) {
      return argv[i + 1]
    }
    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length)
      // Chromium may keep surrounding quotes from the process command line.
      return value.replace(/^"+|"+$/g, '') || null
    }
  }
  return null
}

/** Splits a raw command-line string into argv (handles quoted segments). */
export function parseCommandLineString(commandLine: string): string[] {
  // Each token is adjacent unquoted + quoted chunks, e.g. --flag="C:\My Dir".
  const tokens = commandLine.match(/(?:[^\s"]|"[^"]*")+/g) ?? []
  return tokens.map((token) => token.replace(/"/g, ''))
}

async function probeBrowserArgv(
  cdp: BrowserCommandLineProbe,
  cdpPort?: number,
): Promise<string[]> {
  // BrowserOS wire name first, then upstream CDP "Browser.getCommandLine" so
  // the guard also works against stock Chromium used in integration tests.
  if (typeof cdp.Browser.getBrowserCommandLine === 'function') {
    try {
      const result = await cdp.Browser.getBrowserCommandLine()
      if (Array.isArray(result?.arguments) && result.arguments.length > 0) {
        return result.arguments
      }
    } catch {
      // Fall through to the upstream command below.
    }
  }
  const legacy = cdp.Browser as unknown as {
    getCommandLine?: () => Promise<{ commandLine?: string }>
  }
  if (typeof legacy.getCommandLine === 'function') {
    try {
      const result = await legacy.getCommandLine()
      if (typeof result?.commandLine === 'string' && result.commandLine) {
        return parseCommandLineString(result.commandLine)
      }
    } catch {
      // Unavailable on headless Chromium — fall through to the OS probe.
    }
  }
  // Headless Chromium exposes neither CDP command-line command; read the
  // listening process's command line from the OS via the CDP port instead.
  if (cdpPort !== undefined) {
    const argv = await readBrowserCommandLineByPort(cdpPort)
    if (argv && argv.length > 0) {
      return argv
    }
  }
  throw new ProfileIsolationError(
    'Unable to read the attached browser command line via CDP or the OS; cannot prove profile isolation.',
  )
}

/**
 * Resolves the process listening on `cdpPort` and returns its command line as
 * argv. Used when the attached browser does not implement either CDP
 * command-line command (e.g. headless Chromium).
 */
export async function readBrowserCommandLineByPort(
  cdpPort: number,
): Promise<string[] | null> {
  try {
    if (process.platform === 'win32') {
      const script =
        `$c = Get-NetTCPConnection -LocalPort ${cdpPort} -State Listen ` +
        '-ErrorAction SilentlyContinue | Select-Object -First 1; ' +
        'if ($c) { (Get-CimInstance Win32_Process -Filter ' +
        '"ProcessId=$($c.OwningProcess)").CommandLine }'
      const output = await execText('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        script,
      ])
      const commandLine = output.trim()
      return commandLine ? parseCommandLineString(commandLine) : null
    }
    const pid = (
      await execText('sh', [
        '-c',
        `lsof -nP -iTCP:${cdpPort} -sTCP:LISTEN -t | head -1`,
      ])
    ).trim()
    if (!pid) return null
    const commandLine = (
      await execText('ps', ['-p', pid, '-o', 'command='])
    ).trim()
    return commandLine ? parseCommandLineString(commandLine) : null
  } catch {
    return null
  }
}

async function execText(command: string, args: string[]): Promise<string> {
  const proc = Bun.spawn([command, ...args], {
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const timeout = Bun.sleep(10_000).then(() => {
    proc.kill()
    throw new Error(`Timed out reading command line via ${command}`)
  })
  const text = await Promise.race([new Response(proc.stdout).text(), timeout])
  await proc.exited
  return text
}

export interface ProfileVerification {
  profileDir: string
  expectedDir: string
}

export interface ProfileVerificationOptions {
  /** CDP port of the attached browser — enables the OS command-line fallback. */
  cdpPort?: number
}

/**
 * Verifies the CDP-attached browser runs the configured dedicated Ravager
 * profile. Fails closed with ProfileIsolationError on any mismatch:
 * missing --user-data-dir (default personal profile), dir mismatch, or a dir
 * nested under a personal profile root.
 */
export async function verifyAttachedBrowserProfile(
  cdp: BrowserCommandLineProbe,
  expectedDir: string = getRavagerProfileDir(),
  options: ProfileVerificationOptions = {},
): Promise<ProfileVerification> {
  assertDedicatedProfileDir(expectedDir)

  const argv = await probeBrowserArgv(cdp, options.cdpPort)
  const actualDir = extractUserDataDir(argv)
  if (!actualDir) {
    throw new ProfileIsolationError(
      'Attached browser has no --user-data-dir: it is running a default ' +
        '(personal) profile. Ravager requires the dedicated ' +
        `"${RAVAGER_PROFILE_ID}" profile at ${expectedDir}.`,
    )
  }

  const normalizedActual = normalizeForCompare(
    realpathOrResolved(actualDir),
    process.platform,
  )
  const normalizedExpected = normalizeForCompare(
    realpathOrResolved(expectedDir),
    process.platform,
  )
  if (normalizedActual !== normalizedExpected) {
    throw new ProfileIsolationError(
      `Attached browser profile "${actualDir}" does not match the dedicated ` +
        `Ravager profile "${expectedDir}". Refusing to run browser work ` +
        'against a non-dedicated profile.',
    )
  }

  return { profileDir: actualDir, expectedDir }
}
