"use strict";

const net = require("node:net");
const sharedLogger = require("../../../shared/utils/logger");
const { loadMLConfig } = require("./config");
const { ERROR_CODES, MLClientError, error } = require("./errors");
const { encodeFrame, FrameDecoder } = require("./protocol");
const {
  validateTag,
  validateInternships,
  validateResponseEnvelope,
  validateInternshipResponse,
} = require("./validation");

function defaultLogger() {
  return {
    info: sharedLogger.logInfo,
    warn: sharedLogger.logWarn,
    error: (message, cause) => sharedLogger.logError(message, cause),
  };
}

class MLClient {
  /**
   * Creates an independent ML API client. Networking is lazy: the first request connects.
   * @param {object} [configuration] validated values or overrides accepted by loadMLConfig
   * @param {object} [dependencies] injectable net, timers, clock and logger for testing
   */
  constructor(configuration = {}, dependencies = {}) {
    this.config = loadMLConfig({}, {}, configuration);
    this.net = dependencies.net || net;
    this.timers = dependencies.timers || { setTimeout, clearTimeout };
    this.now = dependencies.now || Date.now;
    this.logger = dependencies.logger || defaultLogger();

    this.enabled = this.config.enabled;
    this.shutDown = false;
    this.state = this.enabled ? "disconnected" : "disabled";
    this.socket = null;
    this.connectingSocket = null;
    this.socketGeneration = 0;
    this.decoder = new FrameDecoder(this.config.maxFrameSize);
    this.connectPromise = null;
    this.queue = [];
    this.active = null;
    this.pumping = false;
    this.recoveryPromise = null;
    this.recoveryTimer = null;
    this.recoveryTimerResolve = null;
    this.recoveryToken = 0;
    this.recoveryStage = null;
    this.recoveryAttempt = 0;
    this.lastError = null;
  }

  /**
   * Performs one immediate connection attempt and, if needed, awaits the existing
   * configured recovery cycle. It never sends a fabricated service request.
   */
  async connectOrRecover({ restartRecovery = false } = {}) {
    if (this.shutDown) {
      return { status: "cancelled", reason: "shutdown", ...this.getStatus() };
    }
    if (!this.enabled) {
      return { status: "cancelled", reason: "disabled", ...this.getStatus() };
    }
    if (this._socketIsUsable()) {
      return { status: "connected", alreadyConnected: true, ...this.getStatus() };
    }
    if (this.recoveryPromise && !restartRecovery) return this.recoveryPromise;
    if (restartRecovery && this.recoveryPromise) {
      this._cancelRecovery("restarted");
      this._closeSocket();
    }
    try {
      await this._connect(this.config.requestTimeoutMs, false);
      return { status: "connected", alreadyConnected: false, ...this.getStatus() };
    } catch (cause) {
      if (!this.enabled || this.shutDown) {
        return {
          status: "cancelled",
          reason: this.shutDown ? "shutdown" : "disabled",
          ...this.getStatus(),
        };
      }
      this.lastError = this._normalizeConnectionError(cause);
      return this._beginRecovery();
    }
  }

  /** Sends a generic {tag, data} request and returns its complete successful envelope. */
  request(tag, data) {
    try {
      validateTag(tag);
      if (this.shutDown) throw error(ERROR_CODES.CLIENT_SHUT_DOWN, "ML client has been shut down");
      if (!this.enabled) throw error(ERROR_CODES.CLIENT_DISABLED, "ML client is disabled");
      const frame = encodeFrame({ tag, data }, this.config.maxFrameSize);
      const deadline = this.now() + this.config.requestTimeoutMs;
      return new Promise((resolve, reject) => {
        const item = { tag, frame, deadline, resolve, reject, settled: false, timer: null };
        item.timer = this.timers.setTimeout(
          () => this._timeoutItem(item),
          this.config.requestTimeoutMs
        );
        this.queue.push(item);
        this._pump();
      });
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  /** Classifies a validated internship batch and returns only classification results. */
  async classifyInternships(internships) {
    validateInternships(internships, this.config.maxBatchSize);
    const response = await this.request("internship", internships);
    return validateInternshipResponse(response, internships);
  }

  /** Enables future requests. Connection establishment remains lazy. */
  enable() {
    if (this.shutDown) throw error(ERROR_CODES.CLIENT_SHUT_DOWN, "ML client has been shut down");
    if (this.enabled) return false;
    this.enabled = true;
    this.state = "disconnected";
    this.lastError = null;
    this.logger.info("[ML] Client enabled");
    return true;
  }

  /** Disables requests, cancels recovery, rejects pending work, and closes the socket. */
  disable() {
    if (this.shutDown || !this.enabled) return false;
    this.enabled = false;
    this._cancelRecovery("disabled");
    this._closeSocket();
    this._rejectAll(error(ERROR_CODES.CLIENT_DISABLED, "ML client is disabled"));
    this.state = "disabled";
    this.logger.info("[ML] Client disabled");
    return true;
  }

  /** Returns whether runtime enablement is active (not service availability). */
  isEnabled() {
    return this.enabled && !this.shutDown;
  }

  /** Returns a snapshot of connection and recovery state for diagnostics. */
  getStatus() {
    return {
      enabled: this.isEnabled(),
      state: this.state,
      connected: this._socketIsUsable(),
      recovering: this.recoveryPromise !== null,
      recoveryStage: this.recoveryStage,
      recoveryAttempt: this.recoveryAttempt,
      queuedRequests: this.queue.length + (this.active ? 1 : 0),
      lastErrorCode: this.lastError?.code || null,
    };
  }

  /** Permanently stops the client and releases sockets, timers, and pending requests. */
  async shutdown() {
    if (this.shutDown) return;
    this.shutDown = true;
    this.enabled = false;
    this._cancelRecovery("shutdown");
    this._closeSocket();
    this._rejectAll(error(ERROR_CODES.CLIENT_SHUT_DOWN, "ML client has been shut down"));
    this.state = "shut_down";
    this.logger.info("[ML] Client shut down");
  }

  async _pump() {
    if (this.pumping || this.active || !this.queue.length) return;
    this.pumping = true;
    const item = this.queue.shift();
    try {
      if (item.settled) return;
      if (this.shutDown) throw error(ERROR_CODES.CLIENT_SHUT_DOWN, "ML client has been shut down");
      if (!this.enabled) throw error(ERROR_CODES.CLIENT_DISABLED, "ML client is disabled");
      if (this.now() >= item.deadline) throw error(ERROR_CODES.REQUEST_TIMEOUT, "ML request timed out");
      this.active = item;
      await this._ensureAvailable(item.deadline);
      if (item.settled) return;
      if (this.now() >= item.deadline) throw error(ERROR_CODES.REQUEST_TIMEOUT, "ML request timed out");
      this.socket.write(item.frame, cause => {
        if (cause && this.active === item) {
          this._connectionFailure(
            error(ERROR_CODES.CONNECTION_LOST, "Failed to write ML request", { cause })
          );
        }
      });
    } catch (cause) {
      if (this.active === item) this.active = null;
      this._settle(item, "reject", this._normalizeConnectionError(cause));
    } finally {
      this.pumping = false;
      if (!this.active && this.queue.length) queueMicrotask(() => this._pump());
    }
  }

  async _ensureAvailable(deadline) {
    // With no server health tag, this verifies only that the TCP transport is locally usable.
    if (this._socketIsUsable()) return;
    if (this.recoveryPromise) {
      throw error(ERROR_CODES.SERVICE_UNAVAILABLE, "ML service connection is recovering");
    }
    const remaining = deadline - this.now();
    if (remaining <= 0) throw error(ERROR_CODES.REQUEST_TIMEOUT, "ML request timed out");
    try {
      await this._connect(Math.min(remaining, this.config.requestTimeoutMs), false);
    } catch (cause) {
      const connectionError = this._normalizeConnectionError(cause);
      this.lastError = connectionError;
      this._beginRecovery();
      throw connectionError;
    }
  }

  _socketIsUsable() {
    return Boolean(this.socket && !this.socket.destroyed && this.socket.writable);
  }

  _connect(timeoutMs, recovery) {
    if (this.connectPromise) return this.connectPromise;
    if (this.shutDown || !this.enabled) {
      return Promise.reject(error(
        this.shutDown ? ERROR_CODES.CLIENT_SHUT_DOWN : ERROR_CODES.CLIENT_DISABLED,
        this.shutDown ? "ML client has been shut down" : "ML client is disabled"
      ));
    }
    this.state = recovery ? "recovering" : "connecting";
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      const socket = this.net.createConnection({ host: this.config.host, port: this.config.port });
      this.connectingSocket = socket;
      const timeout = this.timers.setTimeout(() => {
        finish(error(ERROR_CODES.CONNECTION_FAILED, "ML connection attempt timed out"));
      }, Math.max(1, timeoutMs));
      const finish = cause => {
        if (settled) return;
        settled = true;
        this.timers.clearTimeout(timeout);
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        if (this.connectingSocket === socket) this.connectingSocket = null;
        if (cause) {
          socket.destroy();
          reject(cause);
          return;
        }
        try {
          this._adoptSocket(socket);
          resolve();
        } catch (adoptionError) {
          socket.destroy();
          reject(adoptionError);
        }
      };
      const onConnect = () => finish();
      const onError = cause => finish(error(
        ERROR_CODES.CONNECTION_FAILED, "Unable to connect to the ML service", { cause }
      ));
      const onClose = () => finish(error(
        ERROR_CODES.CONNECTION_FAILED, "ML connection closed during establishment"
      ));
      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("close", onClose);
    });
    this.connectPromise = promise.finally(() => {
      if (this.connectPromise === wrapped) this.connectPromise = null;
    });
    const wrapped = this.connectPromise;
    return wrapped;
  }

  _adoptSocket(socket) {
    if (this.shutDown || !this.enabled) {
      socket.destroy();
      throw error(
        this.shutDown ? ERROR_CODES.CLIENT_SHUT_DOWN : ERROR_CODES.CLIENT_DISABLED,
        "ML client is not accepting connections"
      );
    }
    this._closeSocket();
    this.socket = socket;
    this.socketGeneration += 1;
    const generation = this.socketGeneration;
    this.decoder.reset();
    socket.on("data", chunk => {
      if (generation === this.socketGeneration) this._onData(chunk);
    });
    socket.on("error", cause => {
      if (generation === this.socketGeneration) {
        this.logger.warn(`[ML] Connection error: ${cause.message}`);
      }
    });
    socket.on("close", () => {
      if (generation === this.socketGeneration) this._onClose();
    });
    this.state = "connected";
    this.lastError = null;
    this.logger.info("[ML] Service connection established");
  }

  _onData(chunk) {
    let messages;
    try {
      messages = this.decoder.push(chunk);
    } catch (cause) {
      this.logger.error("[ML] Protocol failure", cause);
      this._protocolFailure(cause);
      return;
    }
    if (!messages.length) return;
    if (!this.active || messages.length !== 1) {
      this._protocolFailure(error(
        ERROR_CODES.UNEXPECTED_RESPONSE,
        this.active ? "ML service sent multiple responses for one request" : "ML service sent an unsolicited response"
      ));
      return;
    }
    const item = this.active;
    try {
      const response = validateResponseEnvelope(messages[0], item.tag);
      this.active = null;
      this._settle(item, "resolve", response);
      queueMicrotask(() => this._pump());
    } catch (cause) {
      this.active = null;
      this._settle(item, "reject", cause);
      if (cause.code === ERROR_CODES.UNEXPECTED_RESPONSE || cause.code === ERROR_CODES.INVALID_RESPONSE) {
        this._protocolFailure(cause);
      } else {
        queueMicrotask(() => this._pump());
      }
    }
  }

  _onClose() {
    let failure = error(ERROR_CODES.CONNECTION_LOST, "ML service connection closed unexpectedly");
    if (this.decoder.hasIncompleteFrame()) {
      failure = error(ERROR_CODES.INVALID_FRAME, "Connection ended during an ML response frame");
    }
    this.socket = null;
    this.socketGeneration += 1;
    this.decoder.reset();
    this._connectionFailure(failure, false);
  }

  _protocolFailure(cause) {
    const failure = cause instanceof MLClientError
      ? cause : error(ERROR_CODES.INVALID_RESPONSE, "Invalid ML response", { cause });
    this.lastError = failure;
    this._closeSocket();
    this._rejectAll(failure);
    if (this.enabled && !this.shutDown) this._beginRecovery();
  }

  _connectionFailure(cause, closeSocket = true) {
    const failure = this._normalizeConnectionError(cause);
    this.lastError = failure;
    if (closeSocket) this._closeSocket();
    this._rejectAll(failure);
    if (this.enabled && !this.shutDown) this._beginRecovery();
  }

  _normalizeConnectionError(cause) {
    if (cause instanceof MLClientError) return cause;
    return error(ERROR_CODES.CONNECTION_FAILED, "Unable to connect to the ML service", { cause });
  }

  _timeoutItem(item) {
    if (item.settled) return;
    const timeoutError = error(ERROR_CODES.REQUEST_TIMEOUT, "ML request timed out");
    if (this.active === item) {
      this.active = null;
      this._settle(item, "reject", timeoutError);
      this.lastError = timeoutError;
      this._closeSocket();
      if (this.enabled && !this.shutDown) this._beginRecovery();
      return;
    }
    const index = this.queue.indexOf(item);
    if (index !== -1) this.queue.splice(index, 1);
    this._settle(item, "reject", timeoutError);
  }

  _settle(item, method, value) {
    if (!item || item.settled) return;
    item.settled = true;
    this.timers.clearTimeout(item.timer);
    item[method](value);
  }

  _rejectAll(cause) {
    if (this.active) {
      const active = this.active;
      this.active = null;
      this._settle(active, "reject", cause);
    }
    for (const item of this.queue.splice(0)) this._settle(item, "reject", cause);
  }

  _closeSocket() {
    const socket = this.socket;
    const connectingSocket = this.connectingSocket;
    this.socket = null;
    this.connectingSocket = null;
    this.socketGeneration += 1;
    this.decoder.reset();
    if (socket && !socket.destroyed) socket.destroy();
    if (connectingSocket && !connectingSocket.destroyed) connectingSocket.destroy();
  }

  _beginRecovery() {
    if (this.recoveryPromise || !this.enabled || this.shutDown) {
      return this.recoveryPromise || Promise.resolve({
        status: "cancelled",
        reason: this.shutDown ? "shutdown" : "disabled",
        ...this.getStatus(),
      });
    }
    const stages = [
      ["fast", this.config.fastRecoveryRetries, this.config.fastRecoveryDelayMs],
      ["slow", this.config.slowRecoveryRetries, this.config.slowRecoveryDelayMs],
    ];
    if (stages.every(([, attempts]) => attempts === 0)) {
      this.state = "recovery_exhausted";
      this.lastError = error(ERROR_CODES.RECOVERY_EXHAUSTED, "ML connection recovery exhausted");
      return Promise.resolve({ status: "exhausted", ...this.getStatus() });
    }
    const token = ++this.recoveryToken;
    this.state = "recovering";
    this.logger.warn("[ML] Connection recovery started");
    const run = (async () => {
      for (const [stage, attempts, delay] of stages) {
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          this.recoveryStage = stage;
          this.recoveryAttempt = attempt;
          const proceed = await this._recoveryDelay(delay, token);
          if (!proceed) {
            return { status: "cancelled", reason: this.recoveryCancelReason || "cancelled", ...this.getStatus() };
          }
          this.logger.info(`[ML] ${stage} recovery attempt ${attempt} of ${attempts}`);
          try {
            await this._connect(this.config.requestTimeoutMs, true);
            if (token !== this.recoveryToken) {
              return { status: "cancelled", reason: this.recoveryCancelReason || "cancelled", ...this.getStatus() };
            }
            this.recoveryStage = null;
            this.recoveryAttempt = 0;
            this.logger.info("[ML] Connection recovery succeeded");
            return { status: "connected", alreadyConnected: false, ...this.getStatus() };
          } catch (cause) {
            this.lastError = this._normalizeConnectionError(cause);
          }
        }
      }
      if (token !== this.recoveryToken || !this.enabled || this.shutDown) {
        return { status: "cancelled", reason: this.recoveryCancelReason || "cancelled", ...this.getStatus() };
      }
      this._closeSocket();
      this.state = "recovery_exhausted";
      this.recoveryStage = null;
      this.recoveryAttempt = 0;
      this.lastError = error(ERROR_CODES.RECOVERY_EXHAUSTED, "ML connection recovery exhausted");
      this.logger.error("[ML] Connection recovery exhausted", this.lastError);
      return { status: "exhausted", ...this.getStatus() };
    })();
    this.recoveryPromise = run.finally(() => {
      if (token === this.recoveryToken) {
        this.recoveryPromise = null;
        this.recoveryTimer = null;
        this.recoveryTimerResolve = null;
      }
    });
    return this.recoveryPromise;
  }

  _recoveryDelay(delay, token) {
    return new Promise(resolve => {
      this.recoveryTimerResolve = resolve;
      this.recoveryTimer = this.timers.setTimeout(() => {
        this.recoveryTimer = null;
        this.recoveryTimerResolve = null;
        resolve(token === this.recoveryToken && this.enabled && !this.shutDown);
      }, delay);
    });
  }

  _cancelRecovery(reason = "cancelled") {
    this.recoveryCancelReason = reason;
    this.recoveryToken += 1;
    if (this.recoveryTimer) this.timers.clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    if (this.recoveryTimerResolve) this.recoveryTimerResolve(false);
    this.recoveryTimerResolve = null;
    this.recoveryStage = null;
    this.recoveryAttempt = 0;
    // The cancelled async loop retains and settles its own promise. Detach it
    // immediately so an explicit restart can own the single active cycle.
    this.recoveryPromise = null;
  }
}

module.exports = MLClient;
