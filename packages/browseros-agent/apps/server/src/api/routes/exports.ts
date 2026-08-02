/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Export endpoints: GET /threads/:id/export.{md,html,pdf,docx}
 * The caller must pass the global trusted-origin middleware, and the thread
 * must belong to the authenticated (local) tenant — tenant scoping happens
 * in the service layer.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  contentDisposition,
  EXPORT_FORMATS,
  ExportService,
} from '../../services/export-service'
import { serviceErrorResponse } from '../utils/service-errors'

const IdParamSchema = z.object({ id: z.string().min(1) })

export function createExportsRoutes(
  service: ExportService = new ExportService(),
) {
  const app = new Hono()
  for (const format of EXPORT_FORMATS) {
    app.get(
      `/threads/:id/export.${format}`,
      zValidator('param', IdParamSchema),
      async (c) => {
        try {
          const result = await service.exportThread(
            c.req.valid('param').id,
            format,
          )
          return new Response(result.body as BodyInit, {
            status: 200,
            headers: {
              'content-type': result.mediaType,
              'content-disposition': contentDisposition(result.filename),
            },
          })
        } catch (error) {
          return serviceErrorResponse(c, error) ?? Promise.reject(error)
        }
      },
    )
  }
  return app
}
