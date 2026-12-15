"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const MLClient = require("../client");
const { ERROR_CODES, MLClientError } = require("../errors");
const { encodeFrame, FrameDecoder } = require("../protocol");
const fixture = require("../../test-scripts/test-data/internship.json");

const logger = { info() {}, warn() {}, error() {} };
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function eventually(predicate, timeout = 1000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail("condition was not reached before timeout");
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startServer(handler, requestedPort = 0) {
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer(socket => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const decoder = new FrameDecoder(16 * 1024 * 1024);
    socket.on("data", async chunk => {
      let messages;
      try { messages = decoder.push(chunk); } catch { return; }
      for (const message of messages) await handler(message, socket, { connections });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function respond(socket, response, fragments = false) {
  const frame = encodeFrame(response, 16 * 1024 * 1024);
  if (!fragments) return socket.write(frame);
  socket.write(frame.subarray(0, 2));
  setImmediate(() => {
    socket.write(frame.subarray(2, 7));
    setImmediate(() => socket.write(frame.subarray(7)));
  });
}

function client(port, overrides = {}, dependencies = {}) {
  return new MLClient({
    host: "127.0.0.1", port, requestTimeoutMs: 300,
    fastRecoveryRetries: 1, fastRecoveryDelayMs: 10,
    slowRecoveryRetries: 1, slowRecoveryDelayMs: 20,
    ...overrides,
  }, { logger, ...dependencies });
}

function classificationResponse(request) {
  return {
    tag: "internship",
    success: true,
    data: request.data.map(record => ({
      id: record.id,
      status: "classified",
      categories: ["computer_engineering"],
    })),
  };
}

test("generic and internship requests reuse one persistent connection", async t => {
  const requests = [];
  const server = await startServer((request, socket) => {
    requests.push(request);
    respond(socket, request.tag === "internship"
      ? classificationResponse(request)
      : { tag: request.tag, success: true, data: { accepted: true } });
  });
  const ml = client(server.port);
  t.after(async () => { await ml.shutdown(); await server.close(); });

  assert.deepEqual(await ml.request("future", { value: 1 }), {
    tag: "future", success: true, data: { accepted: true },
  });
  const original = structuredClone(fixture);
  const results = await ml.classifyInternships(fixture);
  assert.equal(results.length, fixture.length);
  assert.deepEqual(fixture, original);
  assert.equal(server.connections(), 1);
  assert.deepEqual(requests[1], { tag: "internship", data: fixture });
  assert.equal(ml.getStatus().state, "connected");
});

test("concurrent callers are serialized and responses remain associated", async t => {
  let inHandler = 0;
  let maximum = 0;
  const order = [];
  const server = await startServer(async (request, socket) => {
    inHandler += 1;
    maximum = Math.max(maximum, inHandler);
    order.push(request.data.value);
    if (request.data.value === 1) await wait(30);
    respond(socket, { tag: request.tag, success: true, data: request.data.value });
    inHandler -= 1;
  });
  const ml = client(server.port);
  t.after(async () => { await ml.shutdown(); await server.close(); });

  const values = await Promise.all([
    ml.request("ordered", { value: 1 }),
    ml.request("ordered", { value: 2 }),
    ml.request("ordered", { value: 3 }),
  ]);
  assert.deepEqual(values.map(value => value.data), [1, 2, 3]);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(maximum, 1);
});

test("fragmented responses are decoded and server failures stay permanent", async t => {
  const server = await startServer((request, socket) => {
    if (request.tag === "failure" || request.tag === "transient-failure") {
      respond(socket, {
        tag: request.tag, success: false,
        error: {
          code: request.tag === "failure" ? "INVALID_REQUEST" : "REQUEST_TIMEOUT",
          message: "rejected",
          recordIndex: 2,
        },
      });
    } else {
      respond(socket, { tag: request.tag, success: true, data: "résumé 🚀" }, true);
    }
  });
  const ml = client(server.port);
  t.after(async () => { await ml.shutdown(); await server.close(); });

  assert.equal((await ml.request("fragment", {})).data, "résumé 🚀");
  await assert.rejects(ml.request("failure", {}), cause => {
    assert.equal(cause.code, ERROR_CODES.SERVER_ERROR);
    assert.equal(cause.transient, false);
    assert.deepEqual(cause.details, { serverCode: "INVALID_REQUEST", recordIndex: 2 });
    return true;
  });
  await assert.rejects(
    ml.request("transient-failure", {}),
    cause => cause.code === ERROR_CODES.SERVER_ERROR && cause.transient === true
  );
  assert.equal(ml.getStatus().connected, true);
});

test("malformed, unexpected, and partial responses reject with structured errors", async t => {
  for (const [mode, expected] of [
    ["malformed", ERROR_CODES.MALFORMED_JSON],
    ["unexpected", ERROR_CODES.UNEXPECTED_RESPONSE],
    ["partial", ERROR_CODES.INVALID_FRAME],
  ]) {
    const server = await startServer((request, socket) => {
      if (mode === "malformed") {
        const frame = Buffer.from([0, 0, 0, 1, 123]);
        socket.write(frame);
      } else if (mode === "unexpected") {
        respond(socket, { tag: request.tag + "-other", success: true, data: null });
      } else {
        socket.write(Buffer.from([0, 0, 0, 10, 123]));
        socket.destroy();
      }
    });
    const ml = client(server.port, { fastRecoveryRetries: 0, slowRecoveryRetries: 0 });
    await assert.rejects(ml.request("test", {}), cause => cause.code === expected);
    await ml.shutdown();
    await server.close();
  }
});

test("invalid requests, runtime enablement, status, and shutdown are deterministic", async () => {
  const ml = client(8765, { enabled: false });
  assert.equal(ml.isEnabled(), false);
  await assert.rejects(ml.request("tag", {}), cause => cause.code === ERROR_CODES.CLIENT_DISABLED);
  assert.equal(ml.enable(), true);
  assert.equal(ml.isEnabled(), true);
  await assert.rejects(ml.request("", {}), cause => cause.code === ERROR_CODES.INVALID_REQUEST);
  await assert.rejects(ml.classifyInternships({}), cause => cause.code === ERROR_CODES.INVALID_REQUEST);
  await assert.rejects(
    ml.classifyInternships([{ ...fixture[0], extra: true }]),
    cause => cause.code === ERROR_CODES.INVALID_REQUEST
  );
  assert.equal(ml.disable(), true);
  assert.equal(ml.getStatus().state, "disabled");
  await ml.shutdown();
  await assert.rejects(ml.request("tag", {}), cause => cause.code === ERROR_CODES.CLIENT_SHUT_DOWN);
  assert.throws(() => ml.enable(), cause => cause.code === ERROR_CODES.CLIENT_SHUT_DOWN);
});

test("a total request deadline covers a stalled response and does not replay it", async t => {
  let requests = 0;
  const server = await startServer(() => { requests += 1; });
  const ml = client(server.port, {
    requestTimeoutMs: 40, fastRecoveryRetries: 0, slowRecoveryRetries: 0,
  });
  t.after(async () => { await ml.shutdown(); await server.close(); });
  await assert.rejects(ml.request("stall", {}), cause => cause.code === ERROR_CODES.REQUEST_TIMEOUT);
  await wait(20);
  assert.equal(requests, 1);
  assert.equal(ml.getStatus().state, "recovery_exhausted");
});

test("unavailable service fails promptly while fast recovery succeeds independently", async t => {
  const port = await unusedPort();
  const ml = client(port, {
    requestTimeoutMs: 100, fastRecoveryRetries: 5, fastRecoveryDelayMs: 20,
    slowRecoveryRetries: 0,
  });
  t.after(async () => ml.shutdown());
  const started = Date.now();
  await assert.rejects(ml.request("work", { once: true }), cause => {
    assert.equal(cause.code, ERROR_CODES.CONNECTION_FAILED);
    assert.equal(cause.transient, true);
    return true;
  });
  assert.ok(Date.now() - started < 100, "caller did not wait for recovery");

  let received = 0;
  const server = await startServer((request, socket) => {
    received += 1;
    respond(socket, { tag: request.tag, success: true, data: "restored" });
  }, port);
  t.after(() => server.close());
  await eventually(() => ml.getStatus().connected, 500);
  assert.equal(received, 0, "failed request was not replayed");
  assert.equal((await ml.request("work", { twice: true })).data, "restored");
  assert.equal(received, 1);
});

test("recovery advances from fast to slow and resets after success", async t => {
  const port = await unusedPort();
  const ml = client(port, {
    requestTimeoutMs: 80,
    fastRecoveryRetries: 1, fastRecoveryDelayMs: 5,
    slowRecoveryRetries: 2, slowRecoveryDelayMs: 30,
  });
  t.after(async () => ml.shutdown());
  await assert.rejects(ml.request("work", {}));
  await eventually(() => ml.getStatus().recoveryStage === "slow", 300);
  const server = await startServer((request, socket) => {
    respond(socket, { tag: request.tag, success: true, data: true });
  }, port);
  t.after(() => server.close());
  await eventually(() => ml.getStatus().connected, 500);
  assert.equal(ml.getStatus().recoveryStage, null);
  assert.equal(ml.getStatus().recoveryAttempt, 0);
});

test("default recovery performs exactly five fast and five slow attempts then exhausts", async () => {
  const port = await unusedPort();
  let connections = 0;
  const countedNet = {
    createConnection(options) {
      connections += 1;
      return net.createConnection(options);
    },
  };
  const ml = client(port, {
    requestTimeoutMs: 50,
    fastRecoveryRetries: 5, fastRecoveryDelayMs: 1,
    slowRecoveryRetries: 5, slowRecoveryDelayMs: 1,
  }, { net: countedNet });
  await assert.rejects(ml.request("work", {}));
  await eventually(() => ml.getStatus().state === "recovery_exhausted", 1000);
  assert.equal(connections, 11, "one request attempt plus ten background attempts");
  assert.equal(ml.getStatus().lastErrorCode, ERROR_CODES.RECOVERY_EXHAUSTED);

  await assert.rejects(ml.request("again", {}));
  assert.ok(connections >= 12, "a later request starts a fresh direct attempt");
  await ml.shutdown();
});

test("concurrent failures share recovery; disable and shutdown cancel timers and pending work", async () => {
  const port = await unusedPort();
  let connections = 0;
  const countedNet = {
    createConnection(options) {
      connections += 1;
      return net.createConnection(options);
    },
  };
  const ml = client(port, {
    requestTimeoutMs: 200,
    fastRecoveryRetries: 5, fastRecoveryDelayMs: 100,
    slowRecoveryRetries: 5, slowRecoveryDelayMs: 100,
  }, { net: countedNet });
  const failures = await Promise.allSettled([
    ml.request("one", {}), ml.request("two", {}), ml.request("three", {}),
  ]);
  assert.ok(failures.every(result => result.status === "rejected"));
  assert.equal(connections, 1, "callers do not create competing sockets");
  assert.equal(ml.getStatus().recovering, true);
  ml.disable();
  const afterDisable = connections;
  await wait(130);
  assert.equal(connections, afterDisable);
  assert.equal(ml.getStatus().state, "disabled");
  await ml.shutdown();
  assert.equal(ml.getStatus().queuedRequests, 0);
});

test("disablement settles an active request and closes its connection", async t => {
  const server = await startServer(() => {});
  const ml = client(server.port, { requestTimeoutMs: 500 });
  t.after(() => server.close());
  const pending = ml.request("pending", {});
  await eventually(() => ml.getStatus().connected);
  ml.disable();
  await assert.rejects(pending, cause => cause.code === ERROR_CODES.CLIENT_DISABLED);
  assert.equal(ml.getStatus().connected, false);
  await ml.shutdown();
});

test("disablement destroys a connection that is still being established", async () => {
  class PendingSocket extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.writable = false;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      queueMicrotask(() => this.emit("close"));
    }
  }
  const socket = new PendingSocket();
  const ml = client(8765, { requestTimeoutMs: 500 }, {
    net: { createConnection: () => socket },
  });
  const pending = ml.request("pending", {});
  await eventually(() => ml.getStatus().state === "connecting");
  ml.disable();
  await assert.rejects(pending, cause => cause.code === ERROR_CODES.CLIENT_DISABLED);
  assert.equal(socket.destroyed, true);
  assert.equal(ml.getStatus().state, "disabled");
  await ml.shutdown();
});

test("connectOrRecover establishes transport without submitting a fabricated request", async t => {
  let requests = 0;
  const server = await startServer(() => { requests += 1; });
  const ml = client(server.port);
  t.after(async () => { await ml.shutdown(); await server.close(); });
  const outcome = await ml.connectOrRecover();
  assert.equal(outcome.status, "connected");
  assert.equal(ml.getStatus().connected, true);
  assert.equal(requests, 0);
});

test("connectOrRecover exposes exhaustion and keeps ML enabled for future attempts", async () => {
  const port = await unusedPort();
  const ml = client(port, {
    requestTimeoutMs: 50, fastRecoveryRetries: 1, fastRecoveryDelayMs: 1,
    slowRecoveryRetries: 1, slowRecoveryDelayMs: 1,
  });
  const outcome = await ml.connectOrRecover();
  assert.equal(outcome.status, "exhausted");
  assert.equal(ml.isEnabled(), true);
  assert.equal(ml.getStatus().state, "recovery_exhausted");
  await ml.shutdown();
});

test("manual recovery restart is single-cycle and disablement cancels pending outcomes", async () => {
  const port = await unusedPort();
  const ml = client(port, {
    requestTimeoutMs: 50, fastRecoveryRetries: 3, fastRecoveryDelayMs: 100,
    slowRecoveryRetries: 0,
  });
  const first = ml.connectOrRecover();
  await eventually(() => ml.getStatus().recovering);
  const second = ml.connectOrRecover({ restartRecovery: true });
  assert.equal((await first).status, "cancelled");
  await eventually(() => ml.getStatus().recovering);
  ml.disable();
  const cancelled = await second;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.reason, "disabled");
  await ml.shutdown();
});

test("public failures use MLClientError and internship responses enforce ids/status/categories/cardinality", async t => {
  let mode = "count";
  const server = await startServer((request, socket) => {
    const data = classificationResponse(request).data;
    if (mode === "count") data.pop();
    if (mode === "id") data[0].id = "unknown";
    if (mode === "status") data[0].status = "invented";
    if (mode === "category") data[0].categories = ["invented_category"];
    respond(socket, { tag: request.tag, success: true, data });
  });
  const ml = client(server.port);
  t.after(async () => { await ml.shutdown(); await server.close(); });
  for (mode of ["count", "id", "status", "category"]) {
    await assert.rejects(ml.classifyInternships(fixture), cause => {
      assert.ok(cause instanceof MLClientError);
      return cause.code === ERROR_CODES.INVALID_INTERNSHIP_RESPONSE;
    });
  }
});
