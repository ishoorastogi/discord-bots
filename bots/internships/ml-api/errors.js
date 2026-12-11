"use strict";

const ERROR_CODES = Object.freeze({
  CLIENT_DISABLED: "ML_CLIENT_DISABLED",
  CLIENT_SHUT_DOWN: "ML_CLIENT_SHUT_DOWN",
  SERVICE_UNAVAILABLE: "ML_SERVICE_UNAVAILABLE",
  CONNECTION_FAILED: "ML_CONNECTION_FAILED",
  CONNECTION_LOST: "ML_CONNECTION_LOST",
  REQUEST_TIMEOUT: "ML_REQUEST_TIMEOUT",
  INVALID_REQUEST: "ML_INVALID_REQUEST",
  INVALID_FRAME: "ML_INVALID_FRAME",
  FRAME_TOO_LARGE: "ML_FRAME_TOO_LARGE",
  MALFORMED_JSON: "ML_MALFORMED_JSON",
  INVALID_RESPONSE: "ML_INVALID_RESPONSE",
  INVALID_INTERNSHIP_RESPONSE: "ML_INVALID_INTERNSHIP_RESPONSE",
  SERVER_ERROR: "ML_SERVER_ERROR",
  UNEXPECTED_RESPONSE: "ML_UNEXPECTED_RESPONSE",
  RECOVERY_EXHAUSTED: "ML_RECOVERY_EXHAUSTED",
});

const TRANSIENT_CODES = new Set([
  ERROR_CODES.SERVICE_UNAVAILABLE,
  ERROR_CODES.CONNECTION_FAILED,
  ERROR_CODES.CONNECTION_LOST,
  ERROR_CODES.REQUEST_TIMEOUT,
  ERROR_CODES.RECOVERY_EXHAUSTED,
]);

class MLClientError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "MLClientError";
    this.code = code;
    this.transient = options.transient ?? TRANSIENT_CODES.has(code);
    if (options.details !== undefined) this.details = options.details;
  }
}

function error(code, message, options) {
  return new MLClientError(code, message, options);
}

module.exports = { ERROR_CODES, MLClientError, error };
