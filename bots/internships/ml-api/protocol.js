"use strict";

const { ERROR_CODES, error } = require("./errors");
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function encodeFrame(message, maxFrameSize) {
  let json;
  try {
    json = JSON.stringify(message);
  } catch (cause) {
    throw error(ERROR_CODES.INVALID_REQUEST, "ML request is not JSON-serializable", { cause });
  }
  if (json === undefined) {
    throw error(ERROR_CODES.INVALID_REQUEST, "ML request is not JSON-serializable");
  }
  const payload = Buffer.from(json, "utf8");
  if (payload.length === 0) {
    throw error(ERROR_CODES.INVALID_REQUEST, "ML request payload must not be empty");
  }
  if (payload.length > maxFrameSize || payload.length > 0xffff_ffff) {
    throw error(ERROR_CODES.FRAME_TOO_LARGE, "ML request exceeds the configured frame limit", {
      details: { payloadBytes: payload.length, maxFrameSize },
    });
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload], 4 + payload.length);
}

class FrameDecoder {
  constructor(maxFrameSize) {
    this.maxFrameSize = maxFrameSize;
    this.reset();
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) {
      throw error(ERROR_CODES.INVALID_FRAME, "ML response chunk must be a Buffer");
    }
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const messages = [];
    while (true) {
      if (this.expectedLength === null) {
        if (this.buffer.length < 4) break;
        this.expectedLength = this.buffer.readUInt32BE(0);
        this.buffer = this.buffer.subarray(4);
        if (this.expectedLength === 0) {
          throw error(ERROR_CODES.INVALID_FRAME, "ML response frame length must be positive");
        }
        if (this.expectedLength > this.maxFrameSize) {
          throw error(ERROR_CODES.FRAME_TOO_LARGE, "ML response exceeds the configured frame limit", {
            details: { payloadBytes: this.expectedLength, maxFrameSize: this.maxFrameSize },
          });
        }
      }
      if (this.buffer.length < this.expectedLength) break;
      const payload = this.buffer.subarray(0, this.expectedLength);
      this.buffer = this.buffer.subarray(this.expectedLength);
      this.expectedLength = null;
      try {
        messages.push(JSON.parse(utf8Decoder.decode(payload)));
      } catch (cause) {
        throw error(ERROR_CODES.MALFORMED_JSON, "ML response contains malformed JSON", { cause });
      }
    }
    return messages;
  }

  hasIncompleteFrame() {
    return this.expectedLength !== null || this.buffer.length !== 0;
  }

  finish() {
    if (this.hasIncompleteFrame()) {
      throw error(ERROR_CODES.INVALID_FRAME, "Connection ended during an ML response frame");
    }
  }

  reset() {
    this.buffer = Buffer.alloc(0);
    this.expectedLength = null;
  }
}

module.exports = { encodeFrame, FrameDecoder };
