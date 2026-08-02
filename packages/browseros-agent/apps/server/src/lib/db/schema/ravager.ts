/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Ravager control-plane schema. Source of truth: plan Addendum "Tenancy + schema
 * (final)", "Complete tenant and file model", "Database integrity rules", and
 * Addendum 2. tenant_id is NOT NULL everywhere; local install bootstraps
 * tenant "local". Deletion semantics: RESTRICT for auditable records, CASCADE
 * only for derived non-audit data, SET NULL where the parent is optional.
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

export const tenants = sqliteTable('tenants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const spaces = sqliteTable(
  'spaces',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    icon: text('icon'),
    folderPath: text('folder_path'),
    profileDir: text('profile_dir'),
    instructions: text('instructions'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('spaces_tenant_name_unique').on(t.tenantId, t.name)],
)

export const spaceLinks = sqliteTable('space_links', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'restrict' }),
  spaceId: text('space_id')
    .notNull()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  url: text('url').notNull(),
  title: text('title'),
  createdAt: integer('created_at').notNull(),
})

export const files = sqliteTable(
  'files',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    owningSpaceId: text('owning_space_id').references(() => spaces.id, {
      onDelete: 'set null',
    }),
    storageKind: text('storage_kind', {
      enum: ['space_docs', 'thread_upload', 'artifact', 'export'],
    }).notNull(),
    storagePath: text('storage_path').notNull(),
    originalFilename: text('original_filename').notNull(),
    safeFilename: text('safe_filename').notNull(),
    mediaType: text('media_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    createdBy: text('created_by'),
    createdAt: integer('created_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    uniqueIndex('files_tenant_storage_path_unique').on(
      t.tenantId,
      t.storagePath,
    ),
  ],
)

export const spaceDocs = sqliteTable('space_docs', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'restrict' }),
  spaceId: text('space_id')
    .notNull()
    .references(() => spaces.id, { onDelete: 'restrict' }),
  fileId: text('file_id')
    .notNull()
    .references(() => files.id, { onDelete: 'restrict' }),
  title: text('title'),
  addedAt: integer('added_at').notNull(),
})

export const threads = sqliteTable(
  'threads',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    spaceId: text('space_id').references(() => spaces.id, {
      onDelete: 'set null',
    }),
    title: text('title'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastMessageAt: integer('last_message_at'),
  },
  (t) => [
    index('threads_space_last_message_idx').on(t.spaceId, t.lastMessageAt),
  ],
)

export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'restrict' }),
    spaceId: text('space_id').references(() => spaces.id, {
      onDelete: 'set null',
    }),
    trigger: text('trigger', {
      enum: ['panel', 'hermes', 'mcp', 'n8n', 'telegram'],
    }).notNull(),
    initiatorType: text('initiator_type', {
      enum: ['panel', 'hermes', 'n8n', 'telegram', 'operator', 'system'],
    }).notNull(),
    initiatorId: text('initiator_id').notNull(),
    status: text('status', {
      enum: [
        'queued',
        'running',
        'awaiting_approval',
        'succeeded',
        'failed',
        'cancelled',
      ],
    }).notNull(),
    policyId: text('policy_id'),
    handoffId: text('handoff_id'),
    browserSessionId: text('browser_session_id'),
    activeTabId: text('active_tab_id'),
    idempotencyKey: text('idempotency_key'),
    retryOfRunId: text('retry_of_run_id'),
    attemptNumber: integer('attempt_number').notNull().default(1),
    requestId: text('request_id'),
    traceId: text('trace_id'),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    errorCode: text('error_code'),
    errorDetail: text('error_detail'),
    modelProvider: text('model_provider'),
    modelName: text('model_name'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('runs_thread_started_idx').on(t.threadId, t.startedAt),
    index('runs_space_status_idx').on(t.spaceId, t.status),
    uniqueIndex('runs_initiator_idempotency_unique')
      .on(t.initiatorId, t.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
  ],
)

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'restrict' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    role: text('role', {
      enum: ['user', 'assistant', 'system', 'tool'],
    }).notNull(),
    partsJson: text('parts_json').notNull(),
    citationsJson: text('citations_json'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('messages_thread_created_idx').on(t.threadId, t.createdAt)],
)

export const pendingApprovals = sqliteTable(
  'pending_approvals',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'restrict' }),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'restrict' }),
    actionDescription: text('action_description').notNull(),
    riskLevel: text('risk_level').notNull(),
    status: text('status', {
      enum: ['pending', 'approved', 'rejected', 'expired', 'cancelled'],
    }).notNull(),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull(),
    decidedAt: integer('decided_at'),
    decidedBy: text('decided_by'),
  },
  (t) => [
    index('pending_approvals_status_expires_idx').on(t.status, t.expiresAt),
  ],
)

export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'restrict' }),
    threadId: text('thread_id').references(() => threads.id, {
      onDelete: 'restrict',
    }),
    spaceId: text('space_id').references(() => spaces.id, {
      onDelete: 'set null',
    }),
    requestId: text('request_id'),
    traceId: text('trace_id'),
    sequenceNo: integer('sequence_no').notNull(),
    eventType: text('event_type').notNull(),
    actorType: text('actor_type', {
      enum: [
        'user',
        'operator',
        'agent',
        'system',
        'hermes',
        'n8n',
        'telegram',
      ],
    }).notNull(),
    actorId: text('actor_id'),
    payloadJson: text('payload_json'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('audit_events_run_sequence_unique')
      .on(t.runId, t.sequenceNo)
      .where(sql`run_id IS NOT NULL`),
    index('audit_events_thread_created_idx').on(t.threadId, t.createdAt),
  ],
)

export const browserExecutionGrants = sqliteTable('browser_execution_grants', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'restrict' }),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id, { onDelete: 'restrict' }),
  browserSessionId: text('browser_session_id').notNull(),
  profileId: text('profile_id').notNull(),
  accessMode: text('access_mode', {
    enum: ['trusted_owner', 'delegated'],
  }).notNull(),
  scopeType: text('scope_type', {
    enum: ['profile_wide', 'tab_list'],
  }).notNull(),
  allowedTabIdsJson: text('allowed_tab_ids_json'),
  issuedToType: text('issued_to_type', {
    enum: ['hermes', 'panel', 'n8n', 'system'],
  }).notNull(),
  issuedToId: text('issued_to_id').notNull(),
  status: text('status', {
    enum: ['active', 'revoked', 'expired'],
  }).notNull(),
  issuedAt: integer('issued_at').notNull(),
  expiresAt: integer('expires_at'),
  revokedAt: integer('revoked_at'),
  revokedBy: text('revoked_by'),
})

export const threadSpaceRefs = sqliteTable(
  'thread_space_refs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'cascade' }),
    referencedSpaceId: text('referenced_space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'restrict' }),
    mode: text('mode', { enum: ['persistent', 'run_only'] }).notNull(),
    includeInstructions: integer('include_instructions', { mode: 'boolean' })
      .notNull()
      .default(false),
    includeDocs: integer('include_docs', { mode: 'boolean' })
      .notNull()
      .default(true),
    includeLinks: integer('include_links', { mode: 'boolean' })
      .notNull()
      .default(true),
    includeSkills: integer('include_skills', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdBy: text('created_by'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at'),
  },
  (t) => [
    uniqueIndex('thread_space_refs_unique').on(t.threadId, t.referencedSpaceId),
  ],
)

export const connectors = sqliteTable('connectors', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'restrict' }),
  connectorType: text('connector_type').notNull(),
  displayName: text('display_name').notNull(),
  status: text('status', {
    enum: ['connected', 'disconnected', 'error', 'disabled'],
  }).notNull(),
  // Reference into the future encrypted secrets store. Raw OAuth tokens /
  // API keys must never be written to this table.
  credentialRefId: text('credential_ref_id').notNull(),
  capabilityManifestJson: text('capability_manifest_json').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const connectorScopes = sqliteTable('connector_scopes', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'restrict' }),
  connectorId: text('connector_id')
    .notNull()
    .references(() => connectors.id, { onDelete: 'cascade' }),
  externalScopeType: text('external_scope_type').notNull(),
  externalScopeId: text('external_scope_id').notNull(),
  displayName: text('display_name'),
  permissionLevel: text('permission_level', {
    enum: ['read', 'write'],
  }).notNull(),
  createdAt: integer('created_at').notNull(),
})

export const threadConnectorRefs = sqliteTable(
  'thread_connector_refs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'cascade' }),
    connectorId: text('connector_id')
      .notNull()
      .references(() => connectors.id, { onDelete: 'restrict' }),
    connectorScopeId: text('connector_scope_id').references(
      () => connectorScopes.id,
      { onDelete: 'restrict' },
    ),
    mode: text('mode', { enum: ['persistent', 'run_only'] }).notNull(),
    permissionLevel: text('permission_level', {
      enum: ['read', 'write'],
    }).notNull(),
    createdBy: text('created_by'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at'),
  },
  (t) => [
    uniqueIndex('thread_connector_refs_unique').on(
      t.threadId,
      t.connectorId,
      t.connectorScopeId,
    ),
  ],
)

// Reference only: file metadata (original_filename, media_type, storage_path,
// size, sha256) lives exclusively in `files`.
export const threadAttachments = sqliteTable('thread_attachments', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'restrict' }),
  threadId: text('thread_id')
    .notNull()
    .references(() => threads.id, { onDelete: 'cascade' }),
  fileId: text('file_id')
    .notNull()
    .references(() => files.id, { onDelete: 'restrict' }),
  createdBy: text('created_by'),
  createdAt: integer('created_at').notNull(),
})

export type TenantRow = InferSelectModel<typeof tenants>
export type SpaceRow = InferSelectModel<typeof spaces>
export type NewSpaceRow = InferInsertModel<typeof spaces>
export type ThreadRow = InferSelectModel<typeof threads>
export type NewThreadRow = InferInsertModel<typeof threads>
export type RunRow = InferSelectModel<typeof runs>
export type NewRunRow = InferInsertModel<typeof runs>
export type MessageRow = InferSelectModel<typeof messages>
export type NewMessageRow = InferInsertModel<typeof messages>
export type PendingApprovalRow = InferSelectModel<typeof pendingApprovals>
export type AuditEventRow = InferSelectModel<typeof auditEvents>
export type NewAuditEventRow = InferInsertModel<typeof auditEvents>
export type BrowserExecutionGrantRow = InferSelectModel<
  typeof browserExecutionGrants
>
export type FileRow = InferSelectModel<typeof files>
export type NewFileRow = InferInsertModel<typeof files>
