/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Projects (user-facing term; backed by the `spaces` table per the frozen
 * schema). A Project is the bounded operating environment: instructions,
 * chats, knowledge, skills, artifacts, exports, run history.
 */

import { desc, eq } from 'drizzle-orm'
import { type BrowserOsDatabase, getDb } from '../lib/db'
import { LOCAL_TENANT_ID } from '../lib/db/client'
import { spaces } from '../lib/db/schema'
import { ConflictError, NotFoundError } from './errors'

export interface CreateProjectInput {
  name: string
  icon?: string | null
  folderPath?: string | null
  instructions?: string | null
  tenantId?: string
}

export class ProjectsService {
  constructor(private readonly db: BrowserOsDatabase = getDb()) {}

  create(input: CreateProjectInput) {
    const tenantId = input.tenantId ?? LOCAL_TENANT_ID
    const name = input.name.trim()
    if (!name) {
      throw new ConflictError('Project name must not be empty', 'invalid_name')
    }
    const existing = this.db
      .select()
      .from(spaces)
      .where(eq(spaces.tenantId, tenantId))
      .all()
      .find((row) => row.name === name)
    if (existing) {
      throw new ConflictError(
        `Project named "${name}" already exists`,
        'project_name_taken',
      )
    }
    const now = Date.now()
    const id = crypto.randomUUID()
    this.db
      .insert(spaces)
      .values({
        id,
        tenantId,
        name,
        icon: input.icon ?? null,
        folderPath: input.folderPath ?? null,
        instructions: input.instructions ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    return this.get(id, tenantId)
  }

  list(tenantId: string = LOCAL_TENANT_ID) {
    return this.db
      .select()
      .from(spaces)
      .where(eq(spaces.tenantId, tenantId))
      .orderBy(desc(spaces.createdAt))
      .all()
  }

  get(id: string, tenantId: string = LOCAL_TENANT_ID) {
    const row = this.db.select().from(spaces).where(eq(spaces.id, id)).get()
    if (!row || row.tenantId !== tenantId) {
      throw new NotFoundError('project', id)
    }
    return row
  }
}
