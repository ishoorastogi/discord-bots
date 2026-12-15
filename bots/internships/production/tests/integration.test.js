"use strict";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const {
  createInternshipRetrievalService,
  configureInternshipRetrievalService,
} = require("../../services/getCurrentInternships");
const { createMLStateStore } = require("../../services/mlState");
const { createGracefulShutdown } = require("../../services/lifecycle");
const { buildInternshipEmbed } = require("../../sendInternshipNotification");
const helpers = require("../../services/tests/helpers/unit");

function internship(id, date = 1, overrides = {}) {
  return {
    id, company: `Company ${id}`, role: "Engineering Intern", location: "Austin, TX",
    locations: ["Austin, TX"], applicationUrl: `https://example.com/${id}`,
    datePosted: date, ...overrides,
  };
}

function classified(records, source = "ml") {
  return {
    source,
    classifications: records.map((record, index) => ({
      internship: record,
      identity: record.id,
      fields: index % 2 ? ["general", "ee"] : ["general", "cs"],
      source,
      fallback: { occurred: source === "legacy", scope: source === "legacy" ? "batch" : null, reason: null },
    })),
    diagnostics: {},
  };
}

test("retrieval reads, parses, and classifies once per operation and exposes original records with metadata", async () => {
  const records = [internship("old", 1), internship("new", 2)];
  const readRepository = mock.fn(async () => ({ content: "payload" }));
  const parse = mock.fn(() => records);
  const coordinator = { classifyInternships: mock.fn(async input => classified(input)) };
  const service = createInternshipRetrievalService({ readRepository, parse, coordinator });
  const detailed = await service.getFieldDetailed("general");
  assert.equal(readRepository.mock.callCount(), 1);
  assert.equal(parse.mock.callCount(), 1);
  assert.equal(coordinator.classifyInternships.mock.callCount(), 1);
  assert.equal(coordinator.classifyInternships.mock.calls[0].arguments[0], records);
  assert.deepEqual(detailed.internships, [records[1], records[0]]);
  assert.equal(detailed.classifications[0].internship, records[0]);
  assert.equal(detailed.parsedInternships, records);
});

test("all six public wrappers retain no-argument array interfaces and field mappings", async () => {
  const calls = [];
  const record = internship("one");
  configureInternshipRetrievalService({
    getFieldDetailed: async field => {
      calls.push(field);
      return { internships: [record], classifications: [], classification: { classifications: [] } };
    },
  });
  const current = require("../../services/getCurrentInternships");
  for (const name of ["", "CS", "CE", "EE", "ME", "BM"]) {
    const value = await current[`getCurrent${name}Internships`]();
    assert.deepEqual(value, [record]);
  }
  assert.deepEqual(calls, ["general", "cs", "ce", "ee", "me", "bm"]);
});

test("concurrent retrievals share a coordinator while keeping operation metadata isolated", async () => {
  let sequence = 0;
  const coordinator = {
    classifyInternships: async input => {
      const operation = ++sequence;
      await new Promise(resolve => setImmediate(resolve));
      const output = classified(input);
      output.operation = operation;
      return output;
    },
  };
  const service = createInternshipRetrievalService({
    readRepository: async () => ({ content: "x" }),
    parse: () => [internship(`operation-${sequence + 1}`)],
    coordinator,
  });
  const [a, b] = await Promise.all([
    service.getFieldDetailed("general"), service.getFieldDetailed("general"),
  ]);
  assert.notEqual(a.classification, b.classification);
  assert.notEqual(a.internships[0], b.internships[0]);
  assert.deepEqual(new Set([a.classification.operation, b.classification.operation]), new Set([1, 2]));
});

test("retrieval propagates repository and unexpected legacy failures instead of concealing them", async () => {
  const offline = createInternshipRetrievalService({
    readRepository: async () => { throw new Error("repository offline"); },
    coordinator: { classifyInternships: async () => classified([]) },
  });
  await assert.rejects(offline.getFieldDetailed("general"), /repository offline/);
  const legacyFailure = createInternshipRetrievalService({
    readRepository: async () => ({ content: "x" }), parse: () => [internship("x")],
    coordinator: { classifyInternships: async () => { throw new Error("legacy failed"); } },
  });
  await assert.rejects(legacyFailure.getFieldDetailed("general"), /legacy failed/);
});

test("empty parsed repositories return empty results without an ML request or invalid zero limit", async () => {
  const coordinator = { classifyInternships: mock.fn(async input => classified(input)) };
  const service = createInternshipRetrievalService({
    readRepository: async () => ({ content: "[]" }), coordinator,
  });
  const detailed = await service.getFieldDetailed("general");
  assert.deepEqual(detailed.internships, []);
  assert.equal(coordinator.classifyInternships.mock.callCount(), 1);
  assert.deepEqual(coordinator.classifyInternships.mock.calls[0].arguments[0], []);
});

test("ML state uses persisted boolean precedence, configured defaults, atomic saves, and safe invalid-state fallback", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "internship-ml-state-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const warnings = [];
  const store = createMLStateStore({ filePath, logger: { warn: message => warnings.push(message) } });
  assert.equal(store.getEnabled(true), true);
  store.setEnabled(false);
  assert.equal(store.getEnabled(true), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), { enabled: false });
  fs.writeFileSync(filePath, JSON.stringify({ enabled: "invalid" }));
  assert.equal(store.getEnabled(true), true);
  assert.equal(warnings.length, 1);
  assert.throws(() => store.setEnabled("yes"), TypeError);
});

test("ML persistence failure leaves runtime mutation to the caller's persistence-first policy", () => {
  const fsModule = {
    readFileSync() { const error = new Error("missing"); error.code = "ENOENT"; throw error; },
    mkdirSync() {}, writeFileSync() { throw new Error("disk full"); }, renameSync() {}, unlinkSync() {},
  };
  const store = createMLStateStore({ filePath: "/isolated/state.json", fsModule, logger: { warn() {} } });
  assert.throws(() => store.setEnabled(true), /disk full/);
});

test("/ml usage, authorization, status, enable follow-ups, disablement, and stale suppression", async () => {
  const command = helpers.load(helpers.bot + "services/commands/mlCommands.js");
  const unauthorized = helpers.message({ author: { id: "stranger" } });
  await command.execute(unauthorized, { user: { id: "999" } }, {}, [], {});
  assert.match(unauthorized.reply.mock.calls[0].arguments[0], /not authorized/);

  const replies = helpers.message();
  const pending = [];
  let status = { enabled: true, connected: false, recovering: false, recoveryStage: null,
    recoveryAttempt: 0, state: "disconnected", lastErrorCode: null };
  const controls = {
    getMLStatus: mock.fn(() => status),
    enableML: mock.fn(async () => status),
    disableML: mock.fn(async () => { status = { ...status, enabled: false }; }),
    connectML: mock.fn(() => new Promise(resolve => pending.push(resolve))),
  };
  await command.execute(replies, { user: { id: "999" } }, {}, [], controls);
  assert.match(replies.reply.mock.calls.at(-1).arguments[0], /<@999> \/ml enable/);
  await command.execute(replies, {}, {}, ["status"], controls);
  assert.match(replies.reply.mock.calls.at(-1).arguments[0], /Enabled: Yes/);
  assert.equal(controls.connectML.mock.callCount(), 0, "status must not initiate recovery");

  await command.execute(replies, {}, {}, ["enable"], controls);
  await command.execute(replies, {}, {}, ["enable"], controls);
  assert.equal(controls.connectML.mock.callCount(), 2);
  pending[0]({ status: "connected" });
  await new Promise(resolve => setImmediate(resolve));
  const beforeFinal = replies.reply.mock.callCount();
  pending[1]({ status: "exhausted" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replies.reply.mock.callCount(), beforeFinal + 1);
  assert.match(replies.reply.mock.calls.at(-1).arguments[0], /remains enabled/);

  await command.execute(replies, {}, {}, ["disable"], controls);
  assert.equal(controls.disableML.mock.callCount(), 1);
  assert.match(replies.reply.mock.calls.at(-1).arguments[0], /keyword-based/);
});

test("graceful shutdown is idempotent, cancels ML notification, and closes independent clients once", async () => {
  const processObject = new EventEmitter();
  processObject.exit = mock.fn();
  const mlClient = { shutdown: mock.fn(async () => {}) };
  const backend = { disconnect: mock.fn() };
  const discordClient = { destroy: mock.fn() };
  const learningSubsystem = { stop: mock.fn(async () => {}) };
  const cancel = mock.fn();
  const lifecycle = createGracefulShutdown({ mlClient, backend, discordClient, learningSubsystem,
    cancelPendingMLNotification: cancel, processObject });
  lifecycle.register();
  lifecycle.register();
  assert.equal(processObject.listenerCount("SIGINT"), 1);
  const first = lifecycle.shutdown(3);
  assert.equal(first, lifecycle.shutdown(4));
  await first;
  assert.equal(mlClient.shutdown.mock.callCount(), 1);
  assert.equal(backend.disconnect.mock.callCount(), 1);
  assert.equal(discordClient.destroy.mock.callCount(), 1);
  assert.equal(learningSubsystem.stop.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(processObject.exit.mock.calls[0].arguments, [3]);
  lifecycle.unregister();
});

test("composition root constructs one shared ML client/coordinator/retrieval service and passes it to digest and commands", async () => {
  const listeners = new Map();
  const ready = new Map();
  const client = {
    user: { id: "bot" }, once: (event, callback) => ready.set(event, callback),
    on: (event, callback) => listeners.set(event, callback), login: mock.fn(async () => {}),
  };
  const mlClient = {
    enable: mock.fn(), disable: mock.fn(), connectOrRecover: mock.fn(), shutdown: mock.fn(),
    getStatus: () => ({ enabled: true, connected: false }), request: mock.fn(), isEnabled: () => true,
  };
  const coordinator = { classifyInternships: mock.fn() };
  const retrievalService = { classifyCurrentInternships: mock.fn(), getFieldDetailed: mock.fn() };
  const createML = mock.fn(() => mlClient);
  const createCoordinator = mock.fn(options => { assert.equal(options.mlClient, mlClient); return coordinator; });
  const createRetrieval = mock.fn(options => { assert.equal(options.coordinator, coordinator); return retrievalService; });
  const configure = mock.fn(service => service);
  const digest = mock.fn(async () => []);
  const mentions = mock.fn(async () => {});
  const register = mock.fn();
  helpers.load(helpers.bot + "index.js", {
    "node-cron": { schedule: mock.fn() },
    [helpers.bot + "api/backendClient.js"]: class {
      connect() {} disconnect() {} enable() {} getStatus() { return { enabled: true, connected: true }; }
    },
    [helpers.bot + "services/backendState.js"]: { getBackendEnabled: () => true, setBackendEnabled() {} },
    [helpers.bot + "ml-api/index.js"]: { createMLClient: createML },
    [helpers.bot + "classification/index.js"]: { createClassificationCoordinator: createCoordinator },
    [helpers.bot + "services/getCurrentInternships.js"]: {
      createInternshipRetrievalService: createRetrieval,
      configureInternshipRetrievalService: configure,
    },
    [helpers.bot + "services/mlState.js"]: { getMLEnabled: () => false, setMLEnabled() {} },
    [helpers.bot + "services/lifecycle.js"]: {
      createGracefulShutdown: () => ({ register, shutdown: mock.fn() }),
    },
    [helpers.bot + "services/commands/mlCommands.js"]: { cancelPendingMLNotification: mock.fn() },
    "shared/discord/createClient.js": { createClient: () => client },
    [helpers.bot + "services/runInternshipDigest.js"]: { runInternshipDigest: digest },
    [helpers.bot + "services/botState.js"]: { isMuted: async () => false },
    [helpers.bot + "services/commands/handleMentionCommand.js"]: { handleMentionCommand: mentions },
  });
  assert.equal(createML.mock.callCount(), 1);
  assert.equal(createML.mock.calls[0].arguments[0].enabled, false);
  assert.equal(createCoordinator.mock.callCount(), 1);
  assert.equal(createRetrieval.mock.callCount(), 1);
  assert.deepEqual(configure.mock.calls[0].arguments, [retrievalService]);
  assert.equal(register.mock.callCount(), 1);
  const { Events } = require("discord.js");
  await ready.get(Events.ClientReady)({ user: { tag: "bot" } });
  assert.equal(digest.mock.calls[0].arguments[0].retrievalService, retrievalService);
  await listeners.get(Events.MessageCreate)({ channelId: helpers.fixtureConfig.internshipChannelId });
  const controls = mentions.mock.calls[0].arguments[3];
  assert.deepEqual(controls.getMLStatus(), mlClient.getStatus());
  assert.equal(typeof controls.enableBackend, "function");
});

test("digest embed preserves listing data, groups, all classifications, and one source label", () => {
  const one = internship("one", 2);
  const two = internship("two", 1);
  const entries = [
    { internship: one, displayCategoryLabel: "Computer Science", fieldLabels: ["CS", "EE"] },
    { internship: two, displayCategoryLabel: "Electrical Engineering", fieldLabels: ["EE"] },
  ];
  const embed = buildInternshipEmbed([one, two], {
    sourceLabel: "Classification: Machine Learning",
    entries,
    groups: [{ entries: [entries[0]] }, { entries: [entries[1]] }],
  }).toJSON();
  assert.equal((embed.description.match(/Classification:/g) || []).length, 1);
  assert.match(embed.fields[0].name, /Computer Science/);
  assert.match(embed.fields[0].value, /Classifications:\*\* CS, EE/);
  assert.match(embed.fields[0].value, /example.com\/one/);
});
