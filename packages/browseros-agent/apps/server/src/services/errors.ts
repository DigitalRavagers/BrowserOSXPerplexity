/**
 * @license
 * Copyright 2026 Digital Ravagers
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Typed service-layer errors mapped to HTTP status codes by API routes.
 */

export class NotFoundError extends Error {
  constructor(
    public readonly entity: string,
    public readonly entityId: string,
  ) {
    super(`${entity} not found: ${entityId}`)
    this.name = 'NotFoundError'
  }
}

/** Invalid state transition or uniqueness conflict (HTTP 409). */
export class ConflictError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message)
    this.name = 'ConflictError'
  }
}

/** Attempted mutation of a run that already reached a terminal state. */
export class TerminalStateError extends ConflictError {
  constructor(runId: string, status: string) {
    super(
      `Run ${runId} is in terminal state "${status}"; no further transitions are allowed`,
      'run_terminal',
    )
    this.name = 'TerminalStateError'
  }
}

/** Parent reference belongs to a different tenant than the caller's. */
export class TenantMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TenantMismatchError'
  }
}
