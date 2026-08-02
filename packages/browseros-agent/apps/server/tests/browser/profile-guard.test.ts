/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertDedicatedProfileDir,
  type BrowserCommandLineProbe,
  extractUserDataDir,
  getRavagerProfileDir,
  isUnderRoot,
  ProfileIsolationError,
  parseCommandLineString,
  personalProfileRoots,
  RAVAGER_PROFILE_ID,
  verifyAttachedBrowserProfile,
} from '../../src/browser/profile-guard'
import { removeTempDirWithRetries } from '../__helpers__/fs'

describe('extractUserDataDir', () => {
  it('parses --user-data-dir=<dir>', () => {
    expect(
      extractUserDataDir(['chrome.exe', '--user-data-dir=/tmp/profile']),
    ).toBe('/tmp/profile')
  })

  it('parses --user-data-dir <dir> (separate arg)', () => {
    expect(
      extractUserDataDir(['chrome.exe', '--user-data-dir', '/tmp/profile']),
    ).toBe('/tmp/profile')
  })

  it('strips surrounding quotes Chromium preserves on Windows', () => {
    expect(
      extractUserDataDir(['chrome.exe', '--user-data-dir="C:\\Profiles\\rav"']),
    ).toBe('C:\\Profiles\\rav')
  })

  it('returns null when the flag is absent', () => {
    expect(extractUserDataDir(['chrome.exe', '--headless=new'])).toBeNull()
  })
})

describe('parseCommandLineString', () => {
  it('splits on spaces and keeps quoted segments whole', () => {
    expect(
      parseCommandLineString(
        'C:\\chrome\\chrome.exe --user-data-dir="C:\\My Profiles\\rav" --headless=new',
      ),
    ).toEqual([
      'C:\\chrome\\chrome.exe',
      '--user-data-dir=C:\\My Profiles\\rav',
      '--headless=new',
    ])
  })
})

describe('isUnderRoot', () => {
  it('matches equal paths case-insensitively on win32', () => {
    expect(isUnderRoot('C:\\FAKE\\Root', 'c:\\fake\\root', 'win32')).toBe(true)
  })

  it('matches nested paths', () => {
    expect(isUnderRoot('/data/root/sub/dir', '/data/root', 'linux')).toBe(true)
  })

  it('rejects sibling paths sharing a prefix', () => {
    expect(isUnderRoot('/data/root2/x', '/data/root', 'linux')).toBe(false)
    expect(isUnderRoot('C:\\FAKE\\root2\\x', 'C:\\FAKE\\root', 'win32')).toBe(
      false,
    )
  })
})

describe('personalProfileRoots', () => {
  it('includes the major Windows personal browsers', () => {
    const roots = personalProfileRoots('win32', {
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    })
    const joined = roots.join('|')
    expect(joined).toContain('Google')
    expect(joined).toContain('Edge')
    expect(joined).toContain('Chromium')
  })
})

describe('assertDedicatedProfileDir', () => {
  const roots = ['C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data']

  it('rejects a dir nested inside a personal Chrome profile', () => {
    expect(() =>
      assertDedicatedProfileDir(
        'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data\\ravager-default',
        roots,
      ),
    ).toThrow(ProfileIsolationError)
  })

  it('accepts a dedicated dir outside personal roots', () => {
    expect(() =>
      assertDedicatedProfileDir(
        'C:\\Users\\u\\.browseros\\profiles\\ravager-default',
        roots,
      ),
    ).not.toThrow()
  })
})

describe('getRavagerProfileDir', () => {
  it('honors RAVAGER_PROFILE_DIR override', () => {
    const prev = process.env.RAVAGER_PROFILE_DIR
    process.env.RAVAGER_PROFILE_DIR = 'D:\\rav-profile'
    try {
      expect(getRavagerProfileDir()).toBe('D:\\rav-profile')
    } finally {
      if (prev === undefined) {
        delete process.env.RAVAGER_PROFILE_DIR
      } else {
        process.env.RAVAGER_PROFILE_DIR = prev
      }
    }
  })

  it('defaults to <browseros-dir>/profiles/ravager-default', () => {
    const prev = process.env.RAVAGER_PROFILE_DIR
    delete process.env.RAVAGER_PROFILE_DIR
    try {
      expect(getRavagerProfileDir()).toContain(RAVAGER_PROFILE_ID)
      expect(getRavagerProfileDir()).toContain('profiles')
    } finally {
      if (prev !== undefined) process.env.RAVAGER_PROFILE_DIR = prev
    }
  })
})

describe('verifyAttachedBrowserProfile', () => {
  const tempDirs: string[] = []
  const mkProfileDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ravager-profile-guard-'))
    tempDirs.push(dir)
    return dir
  }

  const cleanup = async () => {
    const dirs = tempDirs.splice(0, tempDirs.length)
    await Promise.all(dirs.map((dir) => removeTempDirWithRetries(dir)))
  }

  function probeWithArgv(argv: string[]): BrowserCommandLineProbe {
    return {
      Browser: {
        getBrowserCommandLine: async () => ({ arguments: argv }),
      },
    }
  }

  it('passes when the attached browser runs the expected profile dir', async () => {
    const dir = mkProfileDir()
    const result = await verifyAttachedBrowserProfile(
      probeWithArgv(['chrome.exe', `--user-data-dir=${dir}`]),
      dir,
    )
    expect(result.profileDir).toBe(dir)
    await cleanup()
  })

  it('fails closed when the browser runs a different profile dir', async () => {
    const expected = mkProfileDir()
    const actual = mkProfileDir()
    await expect(
      verifyAttachedBrowserProfile(
        probeWithArgv(['chrome.exe', `--user-data-dir=${actual}`]),
        expected,
      ),
    ).rejects.toThrow(/does not match the dedicated Ravager profile/)
    await cleanup()
  })

  it('fails closed when the browser runs its default (personal) profile', async () => {
    const expected = mkProfileDir()
    await expect(
      verifyAttachedBrowserProfile(
        probeWithArgv(['chrome.exe', '--headless=new']),
        expected,
      ),
    ).rejects.toThrow(/default \(personal\) profile/)
    await cleanup()
  })

  it('matches profile dirs case-insensitively on Windows', async () => {
    const dir = mkProfileDir()
    const swapped = dir.replace(
      /ravager-profile-guard-/,
      'RAVAGER-PROFILE-GUARD-',
    )
    if (process.platform !== 'win32') return
    const result = await verifyAttachedBrowserProfile(
      probeWithArgv(['chrome.exe', `--user-data-dir=${swapped}`]),
      dir,
    )
    expect(result.profileDir).toBe(swapped)
    await cleanup()
  })

  it('falls back to upstream Browser.getCommandLine', async () => {
    const dir = mkProfileDir()
    const probe: BrowserCommandLineProbe = {
      Browser: {
        getBrowserCommandLine: async () => {
          throw new Error('Method not found')
        },
      },
    }
    ;(probe.Browser as unknown as Record<string, unknown>).getCommandLine =
      async () => ({
        commandLine: `chrome.exe --user-data-dir="${dir}" --headless=new`,
      })
    const result = await verifyAttachedBrowserProfile(probe, dir)
    expect(result.profileDir).toBe(dir)
    await cleanup()
  })

  it('fails closed when neither command-line probe is available', async () => {
    const dir = mkProfileDir()
    await expect(
      verifyAttachedBrowserProfile({ Browser: {} }, dir),
    ).rejects.toThrow(ProfileIsolationError)
    await cleanup()
  })
})
