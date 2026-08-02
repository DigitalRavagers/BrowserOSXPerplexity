/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Export service: canonical sanitized document model → Markdown (canonical),
 * PDF, DOCX. Generated server-side from durable thread/run records only —
 * works after restart and covers panel/Hermes/MCP/n8n-initiated work.
 *
 * Excluded by construction: secrets/keys/tokens/cookies/passwords, raw
 * session IDs, hidden system prompts (never persisted as messages), and raw
 * profile paths — none of those are read from the durable tables, and every
 * text field additionally passes the secret redactor.
 */

import { type BrowserOsDatabase, getDb } from '../lib/db'
import { LOCAL_TENANT_ID } from '../lib/db/client'
import { buildExportDocument } from './export/build'
import { renderDocx } from './export/render-docx'
import { renderHtml } from './export/render-html'
import { renderMarkdown } from './export/render-markdown'
import { renderPdf } from './export/render-pdf'
import { safeFileName, slugify } from './export/sanitize'
import { buildExportSections } from './export/sections'

export const EXPORT_FORMATS = ['md', 'html', 'pdf', 'docx'] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]

const MEDIA_TYPES: Record<ExportFormat, string> = {
  md: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export interface ExportResult {
  format: ExportFormat
  mediaType: string
  filename: string
  body: string | Uint8Array
}

export class ExportService {
  constructor(private readonly db: BrowserOsDatabase = getDb()) {}

  async exportThread(
    threadId: string,
    format: ExportFormat,
    options: { tenantId?: string; runId?: string } = {},
  ): Promise<ExportResult> {
    const document = buildExportDocument(threadId, {
      db: this.db,
      tenantId: options.tenantId ?? LOCAL_TENANT_ID,
      runId: options.runId,
    })
    const sections = buildExportSections(document)

    let body: string | Uint8Array
    switch (format) {
      case 'md':
        body = renderMarkdown(sections)
        break
      case 'html':
        body = renderHtml(sections, document.title)
        break
      case 'pdf':
        body = await renderPdf(sections)
        break
      case 'docx':
        body = await renderDocx(sections, document.title)
        break
    }

    const filename = safeFileName(
      `${slugify(document.title)}-${threadId.slice(0, 8)}.${format}`,
    )
    return { format, mediaType: MEDIA_TYPES[format], filename, body }
  }
}

/**
 * Content-Disposition for arbitrary Unicode filenames: ASCII fallback in
 * `filename` plus the RFC 5987 percent-encoded UTF-8 form in `filename*`.
 */
export function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_')
  const encoded = encodeURIComponent(filename)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}
