export class ConnectorError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export function failure(cause: unknown) {
  const error = cause instanceof ConnectorError
    ? cause
    : new ConnectorError("INTERNAL", "Connector operation failed. Check file permissions and server configuration.");
  return { ok: false, error: { code: error.code, message: error.message, retryable: error.retryable, details: error.details } };
}
