/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Fixture-first export acceptance (PRD "Verification additions, final round"):
 * one fixed test thread with markdown formatting, citations, tool summary,
 * Unicode, a malicious filename + unsafe URL, an artifact link, and a
 * Hermes-originated message → MD/PDF/DOCX must carry equivalent visible
 * content, sanitized.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { createExportsRoutes } from '../../src/api/routes/exports'
import { closeDb, initializeDb } from '../../src/lib/db'
import { LOCAL_TENANT_ID } from '../../src/lib/db/client'
import {
  files,
  pendingApprovals,
  threadAttachments,
} from '../../src/lib/db/schema'
import { buildExportDocument } from '../../src/services/export/build'
import { buildPdfLines } from '../../src/services/export/render-pdf'
import { buildExportSections } from '../../src/services/export/sections'
import { ExportService } from '../../src/services/export-service'
import { ProjectsService } from '../../src/services/projects-service'
import { RunsService } from '../../src/services/runs-service'
import { ThreadsService } from '../../src/services/threads-service'
import { removeTempDirWithRetries } from '../__helpers__/fs'

const UNICODE_TITLE = 'Research — Café ☕ 中文测试'
const GOOD_URL = 'https://example.com/report'
const SECRET = 'sk-ant-abc123456789secret'

const tempDirs: string[] = []
function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ravager-export-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  closeDb()
  const dirs = tempDirs.splice(0, tempDirs.length)
  await Promise.all(dirs.map((dir) => removeTempDirWithRetries(dir)))
})

function buildFixture() {
  const handle = initializeDb({ dbPath: join(mkTempDir(), 'test.sqlite') })
  const db = handle.db
  const projects = new ProjectsService(db)
  const threads = new ThreadsService(db)
  const runs = new RunsService(db)

  const project = projects.create({ name: 'Fixture Project' })
  const thread = threads.create({
    projectId: project.id,
    title: UNICODE_TITLE,
  })

  // Thread-level user message: markdown formatting + raw HTML (must be inert).
  threads.appendMessage({
    threadId: thread.id,
    role: 'user',
    parts: [
      {
        type: 'text',
        text: "**bold** question <script>alert('x')</script> — is it real?",
      },
    ],
    createdAt: 1000,
  })

  // Run 1 (panel): citations (good / unsafe / unicode), tool parts, artifact,
  // decided approval, secret-bearing text; completed.
  const run1 = runs.create({
    threadId: thread.id,
    trigger: 'panel',
    initiatorType: 'panel',
    initiatorId: 'george',
  }).run
  runs.transition(run1.id, { to: 'running' })

  threads.appendMessage({
    threadId: thread.id,
    runId: run1.id,
    role: 'assistant',
    parts: [
      {
        type: 'text',
        text: `Answer with citations. Key: ${SECRET}`,
      },
      { type: 'tool-web_search', toolName: 'web_search' },
      { type: 'tool-web_search', toolName: 'web_search' },
      { type: 'tool-browser_navigate', toolName: 'browser_navigate' },
    ],
    citations: [
      {
        title: 'Good Source',
        url: GOOD_URL,
        excerpt: 'the excerpt',
        retrievedAt: 1700000000000,
        toolCallId: 'tc-1',
      },
      { title: 'Evil Link', url: 'javascript:alert(1)' },
      { title: 'Döcument ÚTF — 中文', url: 'https://example.com/uni' },
    ],
    createdAt: 1001,
  })

  const artifactId = crypto.randomUUID()
  db.insert(files)
    .values({
      id: artifactId,
      tenantId: LOCAL_TENANT_ID,
      storageKind: 'artifact',
      storagePath: `fixture/${artifactId}`,
      originalFilename: '../../etc/passwd',
      safeFilename: 'passwd',
      mediaType: 'text/csv',
      sizeBytes: 123,
      sha256: 'deadbeef',
      createdAt: 1002,
    })
    .run()
  db.insert(threadAttachments)
    .values({
      id: crypto.randomUUID(),
      tenantId: LOCAL_TENANT_ID,
      threadId: thread.id,
      fileId: artifactId,
      createdBy: 'george',
      createdAt: 1002,
    })
    .run()

  db.insert(pendingApprovals)
    .values({
      id: crypto.randomUUID(),
      tenantId: LOCAL_TENANT_ID,
      runId: run1.id,
      threadId: thread.id,
      actionDescription: 'publish draft to blog',
      riskLevel: 'high',
      status: 'rejected',
      createdAt: 1002,
      decidedAt: 1003,
      decidedBy: 'george',
    })
    .run()

  runs.transition(run1.id, { to: 'succeeded' })

  // Run 2 (Hermes): assistant message authored by Hermes; still active →
  // every format must be labeled "Partial snapshot".
  const run2 = runs.create({
    threadId: thread.id,
    trigger: 'hermes',
    initiatorType: 'hermes',
    initiatorId: 'hermes-vps',
  }).run
  runs.transition(run2.id, { to: 'running' })
  threads.appendMessage({
    threadId: thread.id,
    runId: run2.id,
    role: 'assistant',
    parts: [{ type: 'text', text: 'Hermes intermediate result' }],
    createdAt: 1004,
  })

  return { handle, project, thread, run1, run2 }
}

describe('canonical export model (fixture)', () => {
  it('builds the sanitized document from persisted records', () => {
    const { handle, thread } = buildFixture()
    const doc = buildExportDocument(thread.id, { db: handle.db })

    expect(doc.title).toBe(UNICODE_TITLE)
    expect(doc.projectName).toBe('Fixture Project')
    expect(doc.isPartial).toBe(true) // run2 still active

    expect(doc.conversation).toHaveLength(1)
    expect(doc.conversation[0].authorLabel).toBe('You')

    const [run1, run2] = doc.runs
    expect(run1.originLabel).toBe('Started by You')
    expect(run2.originLabel).toBe('Started by Hermes')
    expect(run2.isTerminal).toBe(false)

    // Hermes-originated assistant message is labeled Hermes.
    expect(run2.messages[0].authorLabel).toBe('Hermes')
    expect(run1.messages[0].authorLabel).toBe('Ravager')

    // Tool summary from message parts.
    expect(run1.toolSummary).toEqual([
      { tool: 'browser_navigate', count: 1 },
      { tool: 'web_search', count: 2 },
    ])

    // Citations: good kept, javascript: dropped, unicode preserved.
    const citations = run1.messages[0].citations
    expect(citations[0].url).toBe(GOOD_URL)
    expect(citations[1].url).toBeNull()
    expect(citations[1].urlRemoved).toBe(true)
    expect(citations[2].title).toContain('中文')

    // Artifact name reduced to a safe basename.
    expect(run1.artifacts[0].name).toBe('passwd')

    // Approval decision captured.
    expect(run1.approvals[0]).toMatchObject({
      decision: 'rejected',
      decidedBy: 'george',
    })

    // Secret redacted at the model level.
    expect(run1.messages[0].text).not.toContain(SECRET)
    expect(run1.messages[0].text).toContain('[REDACTED]')
  })
})

describe('renderers carry identical sanitized content', () => {
  const KEY_STRINGS = [
    UNICODE_TITLE,
    'Hermes',
    'Partial snapshot',
    GOOD_URL,
    '[REDACTED]',
    'web_search ×2',
    'passwd',
    'rejected',
    '中文',
  ]

  it('Markdown', async () => {
    const { handle, thread } = buildFixture()
    const service = new ExportService(handle.db)
    const result = await service.exportThread(thread.id, 'md')
    const text = result.body as string

    for (const expected of KEY_STRINGS) {
      expect(text).toContain(expected)
    }
    expect(text).not.toContain('javascript:')
    expect(text).not.toContain(SECRET)
    expect(text).toContain('&lt;script&gt;') // raw HTML inert
    expect(text).not.toContain('<script>')
    expect(result.mediaType).toContain('text/markdown')
    expect(result.filename).toMatch(/\.md$/)
  })

  it('PDF (via its logical line model) and real PDF bytes', async () => {
    const { handle, thread } = buildFixture()
    const doc = buildExportDocument(thread.id, { db: handle.db })
    const lines = buildPdfLines(buildExportSections(doc))
    const text = lines.map((line) => line.text).join('\n')

    for (const expected of KEY_STRINGS) {
      expect(text).toContain(expected)
    }
    expect(text).not.toContain('javascript:')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('<script>')

    const service = new ExportService(handle.db)
    const result = await service.exportThread(thread.id, 'pdf')
    const bytes = result.body as Uint8Array
    expect(bytes.length).toBeGreaterThan(1000)
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-')
    expect(result.mediaType).toBe('application/pdf')
  })

  it('DOCX (document.xml contents)', async () => {
    const { handle, thread } = buildFixture()
    const service = new ExportService(handle.db)
    const result = await service.exportThread(thread.id, 'docx')

    const parts = unzipSync(
      result.body instanceof Uint8Array
        ? result.body
        : new TextEncoder().encode(result.body),
    )
    const xml = new TextDecoder().decode(parts['word/document.xml'])

    for (const expected of KEY_STRINGS) {
      expect(xml).toContain(expected)
    }
    expect(xml).not.toContain('javascript:')
    expect(xml).not.toContain(SECRET)
    expect(xml).not.toContain('<script>alert')
    expect(result.mediaType).toContain('wordprocessingml')
  })
})

describe('export routes', () => {
  it('serves md/pdf/docx with sanitized download filenames; 404s unknown threads', async () => {
    const { handle, thread } = buildFixture()
    const app = createExportsRoutes(new ExportService(handle.db))

    const md = await app.request(`/threads/${thread.id}/export.md`)
    expect(md.status).toBe(200)
    expect(md.headers.get('content-type')).toContain('text/markdown')
    const disposition = md.headers.get('content-disposition') ?? ''
    expect(disposition).toContain('.md')
    expect(disposition).not.toContain('../')

    const pdf = await app.request(`/threads/${thread.id}/export.pdf`)
    expect(pdf.status).toBe(200)
    expect(pdf.headers.get('content-type')).toBe('application/pdf')

    const docx = await app.request(`/threads/${thread.id}/export.docx`)
    expect(docx.status).toBe(200)

    expect((await app.request('/threads/ghost/export.md')).status).toBe(404)
  })
})
