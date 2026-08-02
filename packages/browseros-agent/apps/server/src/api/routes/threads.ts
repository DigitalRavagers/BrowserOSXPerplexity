/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Threads API — durable chats with ordered messages, run history, and an
 * audit timeline, all tenant-scoped.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { AuditService } from '../../services/audit-service'
import { RunsService } from '../../services/runs-service'
import { MESSAGE_ROLES, ThreadsService } from '../../services/threads-service'
import { serviceErrorResponse } from '../utils/service-errors'

const CreateThreadSchema = z.object({
  projectId: z.string().min(1).nullish(),
  title: z.string().nullish(),
})

const AppendMessageSchema = z.object({
  role: z.enum(MESSAGE_ROLES),
  parts: z.unknown().optional(),
  citations: z.unknown().optional(),
  runId: z.string().min(1).nullish(),
})

const IdParamSchema = z.object({ id: z.string().min(1) })
const ListQuerySchema = z.object({ projectId: z.string().min(1).optional() })

export function createThreadsRoutes(
  service: ThreadsService = new ThreadsService(),
  runsService: RunsService = new RunsService(),
  auditService: AuditService = new AuditService(),
) {
  return new Hono()
    .post('/', zValidator('json', CreateThreadSchema), (c) => {
      try {
        const thread = service.create(c.req.valid('json'))
        return c.json({ thread }, 201)
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
    .get('/', zValidator('query', ListQuerySchema), (c) => {
      const { projectId } = c.req.valid('query')
      return c.json({ threads: service.list({ projectId }) })
    })
    .get('/:id', zValidator('param', IdParamSchema), (c) => {
      try {
        return c.json(service.getWithMessages(c.req.valid('param').id))
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
    .post(
      '/:id/messages',
      zValidator('param', IdParamSchema),
      zValidator('json', AppendMessageSchema),
      (c) => {
        try {
          const body = c.req.valid('json')
          const message = service.appendMessage({
            threadId: c.req.valid('param').id,
            runId: body.runId ?? null,
            role: body.role,
            parts: body.parts ?? [],
            citations: body.citations,
          })
          return c.json({ message }, 201)
        } catch (error) {
          return serviceErrorResponse(c, error) ?? Promise.reject(error)
        }
      },
    )
    .get('/:id/runs', zValidator('param', IdParamSchema), (c) => {
      try {
        return c.json({
          runs: runsService.listForThread(c.req.valid('param').id),
        })
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
    .get('/:id/audit', zValidator('param', IdParamSchema), (c) => {
      try {
        const threadId = c.req.valid('param').id
        service.get(threadId) // 404 check
        return c.json({ events: auditService.listForThread(threadId) })
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
}
