/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Runs API — the durable execution contract. Runs are created BEFORE any
 * activity, transition through validated states only, reach immutable
 * terminal states, and retry only as new linked runs.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { AUDIT_ACTOR_TYPES } from '../../services/audit-service'
import {
  RUN_INITIATOR_TYPES,
  RUN_STATUSES,
  RUN_TRIGGERS,
  RunsService,
} from '../../services/runs-service'
import { MESSAGE_ROLES, ThreadsService } from '../../services/threads-service'
import { serviceErrorResponse } from '../utils/service-errors'

const CreateRunSchema = z.object({
  threadId: z.string().min(1),
  trigger: z.enum(RUN_TRIGGERS),
  initiatorType: z.enum(RUN_INITIATOR_TYPES),
  initiatorId: z.string().min(1),
  projectId: z.string().min(1).nullish(),
  policyId: z.string().min(1).nullish(),
  handoffId: z.string().min(1).nullish(),
  browserSessionId: z.string().min(1).nullish(),
  activeTabId: z.string().min(1).nullish(),
  idempotencyKey: z.string().min(1).nullish(),
  modelProvider: z.string().min(1).nullish(),
  modelName: z.string().min(1).nullish(),
})

const TransitionSchema = z.object({
  to: z.enum(RUN_STATUSES),
  errorCode: z.string().nullish(),
  errorDetail: z.string().nullish(),
  actorType: z.enum(AUDIT_ACTOR_TYPES).optional(),
  actorId: z.string().nullish(),
})

const RetrySchema = z.object({
  actorType: z.enum(AUDIT_ACTOR_TYPES).optional(),
  actorId: z.string().nullish(),
})

const RunMessageSchema = z.object({
  role: z.enum(MESSAGE_ROLES),
  parts: z.unknown().optional(),
  citations: z.unknown().optional(),
})

const IdParamSchema = z.object({ id: z.string().min(1) })

export function createRunsRoutes(
  service: RunsService = new RunsService(),
  threadsService: ThreadsService = new ThreadsService(),
) {
  return new Hono()
    .post('/', zValidator('json', CreateRunSchema), (c) => {
      try {
        const { run, deduplicated } = service.create(c.req.valid('json'))
        return c.json({ run, deduplicated }, deduplicated ? 200 : 201)
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
    .get('/:id', zValidator('param', IdParamSchema), (c) => {
      try {
        return c.json(service.getDetail(c.req.valid('param').id))
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
    .post(
      '/:id/transition',
      zValidator('param', IdParamSchema),
      zValidator('json', TransitionSchema),
      (c) => {
        try {
          const run = service.transition(
            c.req.valid('param').id,
            c.req.valid('json'),
          )
          return c.json({ run })
        } catch (error) {
          return serviceErrorResponse(c, error) ?? Promise.reject(error)
        }
      },
    )
    .post(
      '/:id/messages',
      zValidator('param', IdParamSchema),
      zValidator('json', RunMessageSchema),
      (c) => {
        try {
          const run = service.get(c.req.valid('param').id)
          const body = c.req.valid('json')
          const message = threadsService.appendMessage({
            threadId: run.threadId,
            runId: run.id,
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
    .post(
      '/:id/retry',
      zValidator('param', IdParamSchema),
      zValidator('json', RetrySchema),
      (c) => {
        try {
          const body = c.req.valid('json')
          const result = service.retry(c.req.valid('param').id, {
            actorType: body.actorType ?? 'operator',
            actorId: body.actorId ?? null,
          })
          return c.json(result, 201)
        } catch (error) {
          return serviceErrorResponse(c, error) ?? Promise.reject(error)
        }
      },
    )
}
