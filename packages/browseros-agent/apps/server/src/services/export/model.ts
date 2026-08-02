/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Canonical export document model. ONE sanitized model feeds every renderer
 * (Markdown canonical, PDF, DOCX) so all formats carry identical visible
 * content. Persisted records only — never UI scraping.
 */

export interface ExportCitation {
  title: string
  /** http/https only — unsafe schemes are dropped and flagged. */
  url: string | null
  urlRemoved: boolean
  excerpt: string | null
  retrievedAt: number | null
  toolCallId: string | null
}

export interface ExportMessage {
  role: 'user' | 'assistant' | 'system' | 'tool'
  /** You | Ravager | Hermes | System | Tool */
  authorLabel: string
  createdAt: number
  /** Sanitized literal text (never markup). */
  text: string
  citations: ExportCitation[]
}

export interface ExportToolSummary {
  tool: string
  count: number
}

export interface ExportArtifact {
  name: string
  fileId: string
  kind: string
}

export interface ExportApproval {
  description: string
  riskLevel: string
  decision: string
  decidedBy: string | null
  decidedAt: number | null
}

export interface ExportRun {
  runId: string
  attemptNumber: number
  trigger: string
  /** "Started by You" | "Started by Hermes" | ... */
  originLabel: string
  status: string
  isTerminal: boolean
  startedAt: number | null
  finishedAt: number | null
  errorCode: string | null
  errorDetail: string | null
  messages: ExportMessage[]
  toolSummary: ExportToolSummary[]
  artifacts: ExportArtifact[]
  approvals: ExportApproval[]
}

export interface ExportDocument {
  title: string
  projectName: string | null
  threadId: string
  generatedAt: number
  /** True when any included run is still active → labeled "Partial snapshot". */
  isPartial: boolean
  /** Thread-level messages not attached to any run. */
  conversation: ExportMessage[]
  runs: ExportRun[]
}
