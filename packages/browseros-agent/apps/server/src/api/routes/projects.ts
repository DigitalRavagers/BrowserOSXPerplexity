/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Projects API — user-facing organisation unit (never "Spaces").
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { ProjectsService } from '../../services/projects-service'
import { serviceErrorResponse } from '../utils/service-errors'

const CreateProjectSchema = z.object({
  name: z.string().min(1),
  icon: z.string().nullish(),
  folderPath: z.string().nullish(),
  instructions: z.string().nullish(),
})

const IdParamSchema = z.object({ id: z.string().min(1) })

export function createProjectsRoutes(
  service: ProjectsService = new ProjectsService(),
) {
  return new Hono()
    .post('/', zValidator('json', CreateProjectSchema), (c) => {
      try {
        const project = service.create(c.req.valid('json'))
        return c.json({ project }, 201)
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
    .get('/', (c) => {
      return c.json({ projects: service.list() })
    })
    .get('/:id', zValidator('param', IdParamSchema), (c) => {
      try {
        return c.json({ project: service.get(c.req.valid('param').id) })
      } catch (error) {
        return serviceErrorResponse(c, error) ?? Promise.reject(error)
      }
    })
}
