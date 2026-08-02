/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PDF renderer: canonical sections → paginated PDF via pdf-lib with embedded
 * DejaVu fonts (full Unicode). Deterministic everywhere (no browser needed).
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, type PDFFont, type PDFPage, rgb } from 'pdf-lib'
import { escapeMarkdownHtml } from './sanitize'
import type { ExportSection } from './sections'

interface PdfStyle {
  size: number
  bold: boolean
  indent: number
  gapBefore: number
  color: ReturnType<typeof rgb>
}

const STYLES: Record<ExportSection['kind'], PdfStyle> = {
  h1: { size: 18, bold: true, indent: 0, gapBefore: 0, color: rgb(0, 0, 0) },
  h2: { size: 14, bold: true, indent: 0, gapBefore: 10, color: rgb(0, 0, 0) },
  h3: { size: 11, bold: true, indent: 0, gapBefore: 8, color: rgb(0, 0, 0) },
  paragraph: {
    size: 10,
    bold: false,
    indent: 0,
    gapBefore: 2,
    color: rgb(0, 0, 0),
  },
  bullet: {
    size: 10,
    bold: false,
    indent: 14,
    gapBefore: 1,
    color: rgb(0, 0, 0),
  },
  meta: {
    size: 8,
    bold: false,
    indent: 0,
    gapBefore: 2,
    color: rgb(0.35, 0.35, 0.35),
  },
  divider: {
    size: 4,
    bold: false,
    indent: 0,
    gapBefore: 8,
    color: rgb(0.8, 0.8, 0.8),
  },
}

const PAGE = { width: 595, height: 842, margin: 50 }

export interface PdfLine {
  text: string
  kind: ExportSection['kind']
}

/** Flattened logical lines — what the PDF paginates. Exposed for tests. */
export function buildPdfLines(sections: ExportSection[]): PdfLine[] {
  const lines: PdfLine[] = []
  for (const section of sections) {
    if (section.kind === 'divider') {
      lines.push({ text: '', kind: 'divider' })
      continue
    }
    const prefix = section.kind === 'bullet' ? '• ' : ''
    const texts =
      section.kind === 'paragraph' ? section.text.split('\n') : [section.text]
    for (const text of texts) {
      // Same HTML-neutralizing as the canonical Markdown: content stays inert.
      lines.push({
        text: `${prefix}${escapeMarkdownHtml(text)}`,
        kind: section.kind,
      })
    }
  }
  return lines
}

export interface RenderPdfOptions {
  fontsDir?: string
}

function resolveFontsDir(options: RenderPdfOptions): string {
  if (options.fontsDir && existsSync(options.fontsDir)) return options.fontsDir
  const sourceDir = fileURLToPath(
    new URL('../../../assets/fonts', import.meta.url),
  )
  if (existsSync(sourceDir)) return sourceDir
  throw new Error(
    `Export fonts not found. Checked: ${options.fontsDir ?? '(none)'}, ${sourceDir}`,
  )
}

function wrapText(
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number,
): string[] {
  if (!text) return ['']
  const words = text.split(' ')
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate
      continue
    }
    if (current) lines.push(current)
    // Hard-split tokens that exceed the line width on their own (URLs etc).
    if (font.widthOfTextAtSize(word, size) > maxWidth) {
      let chunk = ''
      for (const char of word) {
        if (font.widthOfTextAtSize(chunk + char, size) > maxWidth && chunk) {
          lines.push(chunk)
          chunk = char
        } else {
          chunk += char
        }
      }
      current = chunk
    } else {
      current = word
    }
  }
  if (current) lines.push(current)
  return lines
}

export async function renderPdf(
  sections: ExportSection[],
  options: RenderPdfOptions = {},
): Promise<Uint8Array> {
  const fontsDir = resolveFontsDir(options)
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const regular = await pdf.embedFont(
    readFileSync(join(fontsDir, 'DejaVuSans.ttf')),
  )
  const bold = await pdf.embedFont(
    readFileSync(join(fontsDir, 'DejaVuSans-Bold.ttf')),
  )

  let page: PDFPage = pdf.addPage([PAGE.width, PAGE.height])
  let y = PAGE.height - PAGE.margin

  const usableWidth = PAGE.width - PAGE.margin * 2
  for (const line of buildPdfLines(sections)) {
    const style = STYLES[line.kind]
    y -= style.gapBefore

    if (line.kind === 'divider') {
      y -= 6
      if (y < PAGE.margin) {
        page = pdf.addPage([PAGE.width, PAGE.height])
        y = PAGE.height - PAGE.margin
      }
      page.drawLine({
        start: { x: PAGE.margin, y },
        end: { x: PAGE.width - PAGE.margin, y },
        thickness: 0.5,
        color: style.color,
      })
      continue
    }

    const font = style.bold ? bold : regular
    const wrapped = wrapText(
      line.text,
      font,
      style.size,
      usableWidth - style.indent,
    )
    const lineHeight = style.size * 1.45
    for (const row of wrapped) {
      if (y - lineHeight < PAGE.margin) {
        page = pdf.addPage([PAGE.width, PAGE.height])
        y = PAGE.height - PAGE.margin
      }
      y -= lineHeight
      page.drawText(row, {
        x: PAGE.margin + style.indent,
        y,
        size: style.size,
        font,
        color: style.color,
      })
    }
  }

  return pdf.save()
}
