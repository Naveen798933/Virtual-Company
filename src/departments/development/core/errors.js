export class DepartmentError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'DepartmentError'; this.code = code; this.details = details; }
}
/** Raised when no free provider can serve a request. The run pauses and can be resumed. */
export class ProviderPausedError extends DepartmentError {
  constructor(reason, message, retryAfterMs) { super(reason, message, { retryAfterMs }); this.name = 'ProviderPausedError'; this.retryAfterMs = retryAfterMs; }
}
