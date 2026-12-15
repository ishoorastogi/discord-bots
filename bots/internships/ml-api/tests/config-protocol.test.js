"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_ML_CONFIG, loadMLConfig } = require("../config");
const { ERROR_CODES } = require("../errors");
const { encodeFrame, FrameDecoder } = require("../protocol");
const { validateResponseEnvelope } = require("../validation");

test("configuration exposes the approved defaults", () => {
  assert.deepEqual(loadMLConfig({}, {}), DEFAULT_ML_CONFIG);
  assert.deepEqual(DEFAULT_ML_CONFIG, {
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
});

test("configuration applies JSON, environment, and explicit overrides in order", () => {
  const config = loadMLConfig(
    { enabled: false, host: "json.test", port: 1001 },
    { ML_API_ENABLED: "true", ML_API_HOST: "env.test", ML_API_PORT: "1002" },
    { host: " override.test ", port: 1003 }
  );
  assert.equal(config.enabled, true);
  assert.equal(config.host, "override.test");
  assert.equal(config.port, 1003);
  assert.ok(Object.isFrozen(config));
});

test("configuration rejects invalid host, port, timeout, recovery, and limit values", () => {
  for (const [name, value] of [
    ["enabled", "sometimes"], ["host", ""], ["host", "bad\nhost"],
    ["port", 0], ["port", 65536], ["port", 1.5],
    ["requestTimeoutMs", 0], ["requestTimeoutMs", Infinity],
    ["fastRecoveryRetries", -1], ["slowRecoveryRetries", 1.2],
    ["fastRecoveryDelayMs", -1], ["slowRecoveryDelayMs", NaN],
    ["maxFrameSize", 0], ["maxBatchSize", 0],
  ]) {
    assert.throws(() => loadMLConfig({}, {}, { [name]: value }), TypeError, name);
  }
  assert.throws(() => loadMLConfig([], {}), /must be an object/);
});

test("encoder uses a big-endian UTF-8 byte length and valid JSON", () => {
  const message = { tag: "internship", data: "résumé 🚀" };
  const frame = encodeFrame(message, 1024);
  const payload = frame.subarray(4);
  assert.equal(frame.readUInt32BE(0), Buffer.byteLength(JSON.stringify(message), "utf8"));
  assert.equal(frame.readUInt32BE(0), payload.length);
  assert.deepEqual(JSON.parse(payload.toString("utf8")), message);
});

test("encoder rejects invalid and oversized payloads", () => {
  const circular = {};
  circular.self = circular;
  assert.throws(() => encodeFrame(circular, 100), error => error.code === ERROR_CODES.INVALID_REQUEST);
  assert.throws(
    () => encodeFrame({ data: "too large" }, 4),
    error => error.code === ERROR_CODES.FRAME_TOO_LARGE
  );
});

test("decoder handles complete, fragmented, multiple, trailing, and multibyte frames", () => {
  const one = encodeFrame({ value: "résumé 🚀" }, 1024);
  const two = encodeFrame({ value: 2 }, 1024);
  const decoder = new FrameDecoder(1024);
  assert.deepEqual(decoder.push(one.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(one.subarray(2, 7)), []);
  assert.deepEqual(decoder.push(Buffer.concat([one.subarray(7), two, one.subarray(0, 3)])), [
    { value: "résumé 🚀" }, { value: 2 },
  ]);
  assert.equal(decoder.hasIncompleteFrame(), true);
  assert.throws(() => decoder.finish(), error => error.code === ERROR_CODES.INVALID_FRAME);
  decoder.reset();
  assert.equal(decoder.hasIncompleteFrame(), false);
  assert.deepEqual(decoder.push(one), [{ value: "résumé 🚀" }]);
  decoder.finish();
});

test("decoder rejects zero/oversized lengths, malformed JSON, and invalid chunks", () => {
  const zero = Buffer.alloc(4);
  assert.throws(() => new FrameDecoder(10).push(zero), error => error.code === ERROR_CODES.INVALID_FRAME);
  const large = Buffer.alloc(4);
  large.writeUInt32BE(11);
  assert.throws(() => new FrameDecoder(10).push(large), error => error.code === ERROR_CODES.FRAME_TOO_LARGE);
  const malformedPayload = Buffer.from("{");
  const malformed = Buffer.alloc(5);
  malformed.writeUInt32BE(1);
  malformedPayload.copy(malformed, 4);
  assert.throws(
    () => new FrameDecoder(10).push(malformed),
    error => error.code === ERROR_CODES.MALFORMED_JSON && error.cause instanceof Error
  );
  const invalidUtf8 = Buffer.from([0, 0, 0, 2, 0xc3, 0x28]);
  assert.throws(
    () => new FrameDecoder(10).push(invalidUtf8),
    error => error.code === ERROR_CODES.MALFORMED_JSON
  );
  assert.throws(() => new FrameDecoder(10).push("not a buffer"), /must be a Buffer/);
});

test("failure envelopes may use a null tag without being mistaken for transport success", () => {
  assert.throws(() => validateResponseEnvelope({
    tag: null,
    success: false,
    error: { code: "UNAUTHORIZED", message: "denied" },
  }, "learning_enable"), error =>
    error.code === ERROR_CODES.SERVER_ERROR && error.details.serverCode === "UNAUTHORIZED"
  );
});
