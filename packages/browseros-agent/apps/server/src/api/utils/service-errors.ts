/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Context } from 'hono'
import {
  ConflictError,
  NotFoundError,
  TenantMismatchError,
} from '../../services/errors'

/**
 * Maps typed service errors to HTTP responses. Returns the response when the
 * error was handled, or null so the caller can rethrow unexpected errors.
 */
export function serviceErrorResponse(c: Context, error: unknown) {
  if (error instanceof NotFoundError) {
    return c.json(
      {
        error: {
          name: 'NotFound',
          message: error.message,
          code: 'not_found',
          statusCode: 404,
        },
      },
      404,
    )
  }
  if (error instanceof ConflictError) {
    return c.json(
      {
        error: {
          name: 'Conflict',
          message: error.message,
          code: error.code,
          statusCode: 409,
        },
      },
      409,
    )
  }
  if (error instanceof TenantMismatchError) {
    return c.json(
      {
        error: {
          name: 'Forbidden',
          message: error.message,
          code: 'tenant_mismatch',
          statusCode: 403,
        },
      },
      403,
    )
  }
  return null
}
