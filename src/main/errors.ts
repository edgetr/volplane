import type { Failure } from '../shared/contracts'
export class AppError extends Error {
  constructor(
    public code: Failure['code'],
    message: string
  ) {
    super(message)
  }
}
export class GmailMutationRejected extends AppError {
  constructor(public status: number) {
    super('provider', `Gmail rejected this action (HTTP ${status}).`)
  }
}
// A mutation whose connection ended before Gmail had the whole request, so it cannot have
// changed anything: a failure, never an uncertain result.
export class GmailNotSubmitted extends AppError {
  constructor() {
    super('provider', "Gmail didn't receive the whole request, so nothing changed. Try again.")
  }
}
// A read Gmail refused with a non-retryable 4xx. Unlike rate limits, server errors or expired
// access, it concerns the requested resource, so sync can skip one conversation on it.
export class GmailReadRejected extends AppError {
  constructor(public status: number) {
    super('provider', `Gmail returned HTTP ${status}.`)
  }
}
// A read that ended in a server error or without any response (offline, timed out) after the
// adapter's retries. Alone it cannot say whether one resource or the whole account is affected.
export class GmailUnavailable extends AppError {
  constructor(code: 'offline' | 'provider', message: string) {
    super(code, message)
  }
}
// Only an actual provider 404 can establish absence. Validation failures never do.
export class GmailNotFound extends AppError {
  constructor(public resource: 'history' | 'thread' | 'attachment' | 'message') {
    super(
      'invalid',
      resource === 'history'
        ? 'Gmail history expired. Resyncing inbox.'
        : 'This Gmail resource is no longer available.'
    )
  }
}
export function publicError(error: unknown): Failure {
  if (error instanceof AppError) return { code: error.code, message: error.message }
  if (error instanceof Error && error.name === 'AbortError')
    return { code: 'cancelled', message: 'Operation cancelled.' }
  // Never return provider response bodies, filesystem paths, tokens or mail in diagnostics.
  return {
    code: 'provider',
    message: 'Volplane could not complete this operation.'
  }
}
