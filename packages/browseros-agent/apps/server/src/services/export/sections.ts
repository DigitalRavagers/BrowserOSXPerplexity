/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Canonical section list: every renderer (MD, HTML→PDF, DOCX) consumes this
 * ONE structure, which is what guarantees identical visible content across
 * formats.
 */

import type {
  ExportCitation,
  ExportDocument,
  ExportMessage,
  ExportRun,
} from './model'
import { formatTimestamp } from './sanitize'

export type ExportSection =
  | { kind: 'h1' | 'h2' | 'h3'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'divider' }

function citationSections(citations: ExportCitation[]): ExportSection[] {
  if (citations.length === 0) return []
  const out: ExportSection[] = [{ kind: 'meta', text: 'Sources:' }]
  citations.forEach((citation, index) => {
    const link = citation.url ?? '(link removed: unsafe scheme)'
    const retrieved = citation.retrievedAt
      ? ` — retrieved ${formatTimestamp(citation.retrievedAt)}`
      : ''
    const excerpt = citation.excerpt ? ` — “${citation.excerpt}”` : ''
    out.push({
      kind: 'bullet',
      text: `[${index + 1}] ${citation.title} — ${link}${retrieved}${excerpt}`,
    })
  })
  return out
}

function messageSections(message: ExportMessage): ExportSection[] {
  const out: ExportSection[] = [
    {
      kind: 'h3',
      text: `${message.authorLabel} — ${formatTimestamp(message.createdAt)}`,
    },
  ]
  if (message.text) {
    out.push({ kind: 'paragraph', text: message.text })
  }
  out.push(...citationSections(message.citations))
  return out
}

function runSections(run: ExportRun): ExportSection[] {
  const out: ExportSection[] = [
    { kind: 'divider' },
    {
      kind: 'h2',
      text: `Run ${run.runId} (attempt ${run.attemptNumber}) — ${run.originLabel}`,
    },
    {
      kind: 'meta',
      text:
        `Trigger: ${run.trigger} · Status: ${run.status}` +
        (run.startedAt ? ` · Started: ${formatTimestamp(run.startedAt)}` : '') +
        (run.finishedAt
          ? ` · Finished: ${formatTimestamp(run.finishedAt)}`
          : ''),
    },
  ]
  if (run.errorCode) {
    out.push({
      kind: 'meta',
      text:
        `Error: ${run.errorCode}` +
        (run.errorDetail ? ` — ${run.errorDetail}` : ''),
    })
  }
  if (run.toolSummary.length > 0) {
    out.push({
      kind: 'meta',
      text: `Tools used: ${run.toolSummary
        .map((t) => `${t.tool} ×${t.count}`)
        .join(', ')}`,
    })
  }
  for (const approval of run.approvals) {
    out.push({
      kind: 'meta',
      text:
        `Approval: ${approval.description} (risk: ${approval.riskLevel}) — ` +
        `${approval.decision}` +
        (approval.decidedBy ? ` by ${approval.decidedBy}` : '') +
        (approval.decidedAt
          ? ` at ${formatTimestamp(approval.decidedAt)}`
          : ''),
    })
  }
  for (const artifact of run.artifacts) {
    out.push({
      kind: 'bullet',
      text: `Artifact: ${artifact.name} (${artifact.kind}, file ${artifact.fileId})`,
    })
  }
  for (const message of run.messages) {
    out.push(...messageSections(message))
  }
  return out
}

/** Builds the canonical section list consumed by every renderer. */
export function buildExportSections(doc: ExportDocument): ExportSection[] {
  const out: ExportSection[] = [
    { kind: 'h1', text: doc.title },
    {
      kind: 'meta',
      text:
        `Thread: ${doc.threadId}` +
        (doc.projectName ? ` · Project: ${doc.projectName}` : '') +
        ` · Exported: ${formatTimestamp(doc.generatedAt)}`,
    },
  ]
  if (doc.isPartial) {
    out.push({
      kind: 'meta',
      text: 'Partial snapshot — one or more runs are still active.',
    })
  }
  if (doc.conversation.length > 0) {
    out.push({ kind: 'h2', text: 'Conversation' })
    for (const message of doc.conversation) {
      out.push(...messageSections(message))
    }
  }
  for (const run of doc.runs) {
    out.push(...runSections(run))
  }
  return out
}
