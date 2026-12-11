"use strict";

const DEFAULT_ML_CONFIG = Object.freeze({
  enabled: true,
  host: "127.0.0.1",
  port: 8765,
  requestTimeoutMs: 15_000,
  fastRecoveryRetries: 5,
  fastRecoveryDelayMs: 5_000,
  slowRecoveryRetries: 5,
  slowRecoveryDelayMs: 30_000,
  maxFrameSize: 16 * 1024 * 1024,
  maxBatchSize: 10_000,
});

const ENV_NAMES = Object.freeze({
  enabled: "ML_API_ENABLED",
  host: "ML_API_HOST",
  port: "ML_API_PORT",
  requestTimeoutMs: "ML_API_REQUEST_TIMEOUT_MS",
  fastRecoveryRetries: "ML_API_FAST_RECOVERY_RETRIES",
  fastRecoveryDelayMs: "ML_API_FAST_RECOVERY_DELAY_MS",
  slowRecoveryRetries: "ML_API_SLOW_RECOVERY_RETRIES",
  slowRecoveryDelayMs: "ML_API_SLOW_RECOVERY_DELAY_MS",
  maxFrameSize: "ML_API_MAX_FRAME_SIZE",
  maxBatchSize: "ML_API_MAX_BATCH_SIZE",
});

function supplied(value) {
  return value !== undefined && value !== null && value !== "";
}

function booleanValue(value, name) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.trim().toLowerCase() === "true") return true;
    if (value.trim().toLowerCase() === "false") return false;
  }
  throw new TypeError(`${name} must be true or false`);
}

function integerValue(value, name, minimum, maximum) {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new TypeError(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

function choose(name, json, env, overrides) {
  if (Object.hasOwn(overrides, name)) return overrides[name];
  const environmentValue = env[ENV_NAMES[name]];
  if (supplied(environmentValue)) return environmentValue;
  if (Object.hasOwn(json, name)) return json[name];
  return DEFAULT_ML_CONFIG[name];
}

/** Builds and validates ML client configuration.
 * Precedence is explicit overrides, environment, Internship Bot JSON, defaults.
 */
function loadMLConfig(json = {}, env = process.env, overrides = {}) {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new TypeError("ml configuration must be an object");
  }
  if (overrides === null || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new TypeError("ML configuration overrides must be an object");
  }

  const host = choose("host", json, env, overrides);
  if (typeof host !== "string" || !host.trim() || /[\0\r\n]/.test(host)) {
    throw new TypeError("ml.host must be a valid nonempty host");
  }

  return Object.freeze({
    enabled: booleanValue(choose("enabled", json, env, overrides), "ml.enabled"),
    host: host.trim(),
    port: integerValue(choose("port", json, env, overrides), "ml.port", 1, 65_535),
    requestTimeoutMs: integerValue(
      choose("requestTimeoutMs", json, env, overrides), "ml.requestTimeoutMs", 1, 2_147_483_647
    ),
    fastRecoveryRetries: integerValue(
      choose("fastRecoveryRetries", json, env, overrides), "ml.fastRecoveryRetries", 0, 1_000
    ),
    fastRecoveryDelayMs: integerValue(
      choose("fastRecoveryDelayMs", json, env, overrides), "ml.fastRecoveryDelayMs", 0, 2_147_483_647
    ),
    slowRecoveryRetries: integerValue(
      choose("slowRecoveryRetries", json, env, overrides), "ml.slowRecoveryRetries", 0, 1_000
    ),
    slowRecoveryDelayMs: integerValue(
      choose("slowRecoveryDelayMs", json, env, overrides), "ml.slowRecoveryDelayMs", 0, 2_147_483_647
    ),
    maxFrameSize: integerValue(
      choose("maxFrameSize", json, env, overrides), "ml.maxFrameSize", 1, 0xffff_ffff
    ),
    maxBatchSize: integerValue(
      choose("maxBatchSize", json, env, overrides), "ml.maxBatchSize", 1, 1_000_000
    ),
  });
}

module.exports = { DEFAULT_ML_CONFIG, ENV_NAMES, loadMLConfig };
