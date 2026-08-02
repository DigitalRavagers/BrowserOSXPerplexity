/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { asc, eq, inArray } from 'drizzle-orm'
import { type BrowserOsDatabase, getDb } from '../../lib/db'
import { LOCAL_TENANT_ID } from '../../lib/db/client'
import {
  files,
  messages,
  pendingApprovals,
  runs,
  spaces,
  threadAttachments,
  threads,
} from '../../lib/db/schema'
import { NotFoundError } from '../errors'
import { TERMINAL_RUN_STATUSES } from '../runs-service'
import type {
  ExportArtifact,
  ExportCitation,
  ExportDocument,
  ExportMessage,
  ExportRun,
  ExportToolSummary,
} from './model'
import { cleanText, safeFileName, safeUrl } from './sanitize'

const ORIGIN_LABELS: Record<string, string> = {
  panel: 'Started by You',
  hermes: 'Started by Hermes',
  mcp: 'Started via MCP',
  n8n: 'Started by n8n',
  telegram: 'Started via Telegram',
}

interface ParsedParts {
  text: string
  toolCounts: Map<string, number>
}

/**
 * Extracts visible text and tool usage from AI-SDK message parts. Tolerant of
 * both `tool-<name>` typed parts and explicit `toolName` fields.
 */
export function parseMessageParts(partsJson: string): ParsedParts {
  let parts: unknown
  try {
    parts = JSON.parse(partsJson)
  } catch {
    return { text: '', toolCounts: new Map() }
  }
  if (!Array.isArray(parts)) return { text: '', toolCounts: new Map() }

  const texts: string[] = []
  const toolCounts = new Map<string, number>()
  for (const part of parts as Record<string, unknown>[]) {
    if (!part || typeof part !== 'object') continue
    const type = typeof part.type === 'string' ? part.type : ''
    if (type === 'text' && typeof part.text === 'string') {
      texts.push(part.text)
      continue
    }
    let toolName: string | null = null
    if (type.startsWith('tool-') && type.length > 5) {
      toolName = type.slice(5)
    } else if (typeof part.toolName === 'string' && part.toolName) {
      toolName = part.toolName
    } else if (
      type === 'tool-invocation' &&
      part.toolInvocation &&
      typeof (part.toolInvocation as Record<string, unknown>).toolName ===
        'string'
    ) {
      toolName = (part.toolInvocation as Record<string, unknown>)
        .toolName as string
    }
    if (toolName) {
      toolCounts.set(toolName, (toolCounts.get(toolName) ?? 0) + 1)
    }
  }
  return { text: texts.join('\n'), toolCounts }
}

function parseCitations(citationsJson: string | null): ExportCitation[] {
  if (!citationsJson) return []
  let raw: unknown
  try {
    raw = JSON.parse(citationsJson)
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  return raw.map((item: Record<string, unknown>) => {
    const rawUrl = typeof item.url === 'string' ? item.url : ''
    const url = rawUrl ? safeUrl(rawUrl) : null
    return {
      title: cleanText(String(item.title ?? 'Untitled')),
      url,
      urlRemoved: Boolean(rawUrl) && url === null,
      excerpt:
        typeof item.excerpt === 'string' ? cleanText(item.excerpt) : null,
      retrievedAt:
        typeof item.retrievedAt === 'number' ? item.retrievedAt : null,
      toolCallId: typeof item.toolCallId === 'string' ? item.toolCallId : null,
    }
  })
}

function authorLabelFor(role: string, runInitiatorType: string | null): string {
  if (role === 'user') return 'You'
  if (role === 'system') return 'System'
  if (role === 'tool') return 'Tool'
  // assistant
  return runInitiatorType === 'hermes' ? 'Hermes' : 'Ravager'
}

function toExportMessage(
  row: typeof messages.$inferSelect,
  runInitiatorType: string | null,
): ExportMessage {
  const parsed = parseMessageParts(row.partsJson)
  return {
    role: row.role as ExportMessage['role'],
    authorLabel: authorLabelFor(row.role, runInitiatorType),
    createdAt: row.createdAt,
    text: cleanText(parsed.text),
    citations: parseCitations(row.citationsJson),
  }
}

/**
 * Builds the canonical sanitized export document from persisted records.
 * Works after any restart because it reads only the durable tables.
 */
export function buildExportDocument(
  threadId: string,
  options: {
    tenantId?: string
    runId?: string
    db?: BrowserOsDatabase
    generatedAt?: number
  } = {},
): ExportDocument {
  const db = options.db ?? getDb()
  const tenantId = options.tenantId ?? LOCAL_TENANT_ID

  const thread = db.select().from(threads).where(eq(threads.id, threadId)).get()
  if (!thread || thread.tenantId !== tenantId) {
    throw new NotFoundError('thread', threadId)
  }

  let projectName: string | null = null
  if (thread.spaceId) {
    const project = db
      .select()
      .from(spaces)
      .where(eq(spaces.id, thread.spaceId))
      .get()
    projectName = project?.name ?? null
  }

  let runRows = db
    .select()
    .from(runs)
    .where(eq(runs.threadId, threadId))
    .orderBy(asc(runs.createdAt))
    .all()
    .filter((row) => row.tenantId === tenantId)
  if (options.runId) {
    runRows = runRows.filter((row) => row.id === options.runId)
    if (runRows.length === 0) {
      throw new NotFoundError('run', options.runId)
    }
  }

  const threadMessageRows = db
    .select()
    .from(messages)
    .where(eq(messages.threadId, threadId))
    .orderBy(asc(messages.createdAt))
    .all()
    .filter((row) => row.tenantId === tenantId)

  const runIds = runRows.map((row) => row.id)
  const approvalRows =
    runIds.length > 0
      ? db
          .select()
          .from(pendingApprovals)
          .where(inArray(pendingApprovals.runId, runIds))
          .orderBy(asc(pendingApprovals.createdAt))
          .all()
      : []

  const attachmentRows = db
    .select({
      fileId: threadAttachments.fileId,
      name: files.originalFilename,
      safeName: files.safeFilename,
      kind: files.storageKind,
    })
    .from(threadAttachments)
    .innerJoin(files, eq(threadAttachments.fileId, files.id))
    .where(eq(threadAttachments.threadId, threadId))
    .all()
    .filter((row) => row.kind === 'artifact')
  const artifacts: ExportArtifact[] = attachmentRows.map((row) => ({
    name: safeFileName(row.safeName || row.name),
    fileId: row.fileId,
    kind: row.kind,
  }))

  const conversation = threadMessageRows
    .filter((row) => row.runId === null)
    .map((row) => toExportMessage(row, null))

  const exportRuns: ExportRun[] = runRows.map((run) => {
    const runMessages = threadMessageRows
      .filter((row) => row.runId === run.id)
      .map((row) => toExportMessage(row, run.initiatorType))

    const toolCounts = new Map<string, number>()
    for (const row of threadMessageRows.filter((r) => r.runId === run.id)) {
      const parsed = parseMessageParts(row.partsJson)
      for (const [tool, count] of parsed.toolCounts) {
        toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + count)
      }
    }
    const toolSummary: ExportToolSummary[] = [...toolCounts.entries()]
      .map(([tool, count]) => ({ tool, count }))
      .sort((a, b) => a.tool.localeCompare(b.tool))

    return {
      runId: run.id,
      attemptNumber: run.attemptNumber,
      trigger: run.trigger,
      originLabel: ORIGIN_LABELS[run.trigger] ?? `Started by ${run.trigger}`,
      status: run.status,
      isTerminal: TERMINAL_RUN_STATUSES.includes(
        run.status as (typeof TERMINAL_RUN_STATUSES)[number],
      ),
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      errorCode: run.errorCode,
      errorDetail: run.errorDetail,
      messages: runMessages,
      toolSummary,
      artifacts,
      approvals: approvalRows
        .filter((row) => row.runId === run.id)
        .map((row) => ({
          description: cleanText(row.actionDescription),
          riskLevel: row.riskLevel,
          decision: row.status,
          decidedBy: row.decidedBy,
          decidedAt: row.decidedAt,
        })),
    }
  })

  const isPartial = exportRuns.some((run) => !run.isTerminal)

  return {
    title: cleanText(thread.title ?? 'Conversation'),
    projectName: projectName ? cleanText(projectName) : null,
    threadId,
    generatedAt: options.generatedAt ?? Date.now(),
    isPartial,
    conversation,
    runs: exportRuns,
  }
}
