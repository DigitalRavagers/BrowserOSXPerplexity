/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * DOCX renderer: canonical sections → Word document via the `docx` package.
 * All content is plain text runs — no markup execution surface.
 */

import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx'
import type { ExportSection } from './sections'

const HEADINGS = {
  h1: HeadingLevel.HEADING_1,
  h2: HeadingLevel.HEADING_2,
  h3: HeadingLevel.HEADING_3,
} as const

export async function renderDocx(
  sections: ExportSection[],
  title: string,
): Promise<Buffer> {
  const children: Paragraph[] = []
  for (const section of sections) {
    switch (section.kind) {
      case 'h1':
      case 'h2':
      case 'h3':
        children.push(
          new Paragraph({
            heading: HEADINGS[section.kind],
            children: [new TextRun(section.text)],
          }),
        )
        break
      case 'paragraph':
        for (const line of section.text.split('\n')) {
          children.push(new Paragraph({ children: [new TextRun(line)] }))
        }
        break
      case 'bullet':
        children.push(
          new Paragraph({
            bullet: { level: 0 },
            children: [new TextRun(section.text)],
          }),
        )
        break
      case 'meta':
        children.push(
          new Paragraph({
            children: [
              new TextRun({ text: section.text, color: '595959', size: 16 }),
            ],
          }),
        )
        break
      case 'divider':
        children.push(
          new Paragraph({
            children: [new TextRun('————————————————————')],
          }),
        )
        break
    }
  }

  const doc = new Document({
    title,
    sections: [{ children }],
  })
  return Packer.toBuffer(doc)
}
