/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Self-contained HTML rendering of the canonical sections. Feeds the future
 * CDP printToPDF path; also useful for previews. All content is escaped.
 */

import { escapeHtml } from './sanitize'
import type { ExportSection } from './sections'

export function renderHtml(sections: ExportSection[], title: string): string {
  const body: string[] = []
  for (const section of sections) {
    switch (section.kind) {
      case 'h1':
      case 'h2':
      case 'h3':
        body.push(
          `<${section.kind}>${escapeHtml(section.text)}</${section.kind}>`,
        )
        break
      case 'paragraph':
        for (const line of section.text.split('\n')) {
          body.push(`<p>${escapeHtml(line)}</p>`)
        }
        break
      case 'bullet':
        body.push(`<li>${escapeHtml(section.text)}</li>`)
        break
      case 'meta':
        body.push(`<p class="meta">${escapeHtml(section.text)}</p>`)
        break
      case 'divider':
        body.push('<hr>')
        break
    }
  }
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{font-family:system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#111}',
    '.meta{color:#555;font-size:.85em}',
    'li{margin:.15rem 0}',
    '</style></head><body>',
    ...body,
    '</body></html>',
  ].join('\n')
}
