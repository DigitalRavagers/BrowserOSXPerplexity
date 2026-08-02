/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Canonical Markdown renderer. All persisted content is escaped so embedded
 * HTML/tags render inert; exporter-generated structure is the only markup.
 */

import { escapeMarkdownHtml } from './sanitize'
import type { ExportSection } from './sections'

export function renderMarkdown(sections: ExportSection[]): string {
  const lines: string[] = []
  for (const section of sections) {
    switch (section.kind) {
      case 'h1':
        lines.push(`# ${escapeMarkdownHtml(section.text)}`, '')
        break
      case 'h2':
        lines.push(`## ${escapeMarkdownHtml(section.text)}`, '')
        break
      case 'h3':
        lines.push(`### ${escapeMarkdownHtml(section.text)}`, '')
        break
      case 'paragraph':
        for (const line of section.text.split('\n')) {
          lines.push(escapeMarkdownHtml(line))
        }
        lines.push('')
        break
      case 'bullet':
        lines.push(`- ${escapeMarkdownHtml(section.text)}`)
        break
      case 'meta':
        lines.push(`_${escapeMarkdownHtml(section.text)}_`, '')
        break
      case 'divider':
        lines.push('', '---', '')
        break
    }
  }
  return `${lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`
}
