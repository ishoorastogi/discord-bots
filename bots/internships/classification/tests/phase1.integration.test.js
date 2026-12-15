"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { createMLClient } = require("../../ml-api");
const { encodeFrame, FrameDecoder } = require("../../ml-api/protocol");
const { createClassificationCoordinator } = require("../coordinator");

const silentLogger = { info() {}, warn() {}, error() {} };
const coordinatorLogger = { info() {}, warn() {} };

function internship(id, role = "Software Engineering Intern") {
  return {
    id, company: "Example", role,
    location: "Austin, TX", locations: ["Austin, TX"],
    applicationUrl: `https://example.test/${id}`, datePosted: 1_800_000_000,
  };
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startServer(handler, port = 0) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const decoder = new FrameDecoder(16 * 1024 * 1024);
    socket.on("data", chunk => {
      for (const request of decoder.push(chunk)) handler(request, socket);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function send(socket, response) {
  socket.write(encodeFrame(response, 16 * 1024 * 1024));
}

function client(port, enabled = true) {
  return createMLClient({
    enabled, host: "127.0.0.1", port, requestTimeoutMs: 100,
    fastRecoveryRetries: 0, slowRecoveryRetries: 0,
  }, { logger: silentLogger });
}

test("coordinator uses the actual Phase 1 client for framed and partial responses", async t => {
  const server = await startServer((request, socket) => {
    send(socket, {
      tag: "internship", success: true,
      data: [
        { id: request.data[0].id, status: "classified", categories: ["software_engineering"] },
        { id: request.data[1].id, status: "invented", categories: [] },
      ],
    });
  });
  const mlClient = client(server.port);
  t.after(async () => { await mlClient.shutdown(); await server.close(); });
  const output = await createClassificationCoordinator({ mlClient, logger: coordinatorLogger })
    .classifyInternships([internship("a"), internship("b", "Mechanical Engineering Intern")]);
  assert.equal(output.source, "mixed");
  assert.equal(output.classifications[0].source, "ml");
  assert.equal(output.classifications[1].source, "legacy");
  assert.equal(output.classifications[1].fallback.reason, "invalid_status");
});

test("actual Phase 1 connection failure produces complete fallback without replay", async () => {
  const port = await unusedPort();
  const mlClient = client(port);
  const output = await createClassificationCoordinator({ mlClient, logger: coordinatorLogger })
    .classifyInternships([internship("a")]);
  assert.equal(output.source, "legacy");
  assert.equal(output.diagnostics.fullBatchFallbackReason, "ML_CONNECTION_FAILED");
  await mlClient.shutdown();
});

test("actual Phase 1 disablement and later restoration automatically return to ML", async t => {
  const port = await unusedPort();
  const mlClient = client(port, false);
  const coordinator = createClassificationCoordinator({ mlClient, logger: coordinatorLogger });
  t.after(async () => mlClient.shutdown());
  const disabled = await coordinator.classifyInternships([internship("a")]);
  assert.equal(disabled.diagnostics.fullBatchFallbackReason, "ml_disabled");

  mlClient.enable();
  const failed = await coordinator.classifyInternships([internship("a")]);
  assert.equal(failed.source, "legacy");

  const server = await startServer((request, socket) => send(socket, {
    tag: "internship", success: true,
    data: request.data.map(item => ({
      id: item.id, status: "classified", categories: ["computer_engineering"],
    })),
  }), port);
  t.after(() => server.close());
  const restored = await coordinator.classifyInternships([internship("a")]);
  assert.equal(restored.source, "ml");
  assert.deepEqual(restored.classifications[0].fields, ["general", "ce"]);

  await mlClient.shutdown();
  const shutDown = await coordinator.classifyInternships([internship("a")]);
  assert.equal(shutDown.diagnostics.fullBatchFallbackReason, "ml_disabled");
});
