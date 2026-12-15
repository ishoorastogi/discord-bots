"use strict";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CATEGORIES, ANSWERS } = require("../constants");
const { createLearningAPI } = require("../api");
const { loadLearningConfig } = require("../config");
const {
  MAX_CANDIDATE_REQUEST_BYTES, MAX_HISTORICAL_CANDIDATES, availableHistoricalEntries,
  boundedCandidateEntries, createLearningCoordinator, eligibleCandidate,
} = require("../coordinator");
const { buildFeedback } = require("../feedbackBuilder");
const { answerMapping, pollPayload } = require("../pollService");
const {
  createLearningStateStore, initialState, LearningStateCorruptionError, SCHEMA_VERSION,
} = require("../stateStore");
const { createVoteCollector } = require("../voteCollector");

const maps = () => Object.fromEntries(CATEGORIES.map((category, index) => [category, index / 10]));
const labels = () => Object.fromEntries(CATEGORIES.map(category => [category, 0]));
const status = (overrides = {}) => ({
  enabled: true, activeModelVersion: "v1", previousModelVersions: [], acceptedFeedbackCount: 0,
  acceptedTrainingFeedbackCount: 0, acceptedEvaluationFeedbackCount: 0, rejectedFeedbackCount: 0,
  pendingReviewFeedbackCount: 0, activeCandidateReservationCount: 0,
  newTrainingEligibleExamples: 0, retrainingThreshold: 15, remainingBeforeRetraining: 15,
  automaticTrainingCooldown: { active: false, eligibleAt: null }, pendingAutomaticTraining: false,
  currentTrainingJob: null, currentTrainingState: null, lastTrainingResult: null,
  latestCandidateModel: null, latestEvaluationResult: null, promotionEligibility: null,
  lastPromotionResult: null, lastRollbackResult: null, ...overrides,
});

function candidate(id = "i1", overrides = {}) {
  return {
    id, company: "Example", role: `Software Intern ${id}`, applicationUrl: `https://example.test/${id}`,
    status: "classified", categories: ["software_engineering"], modelVersion: "v1",
    probabilities: maps(), uncertainty: maps(), overallUncertainty: 0.9, ...overrides,
  };
}

function deliveryEntry(value, overrides = {}) {
  return {
    internship: value,
    classification: {
      identity: value.id,
      source: "ml",
      ml: {
        status: value.status, categories: value.categories, modelVersion: value.modelVersion,
        ...(value.probabilities ? { probabilities: value.probabilities } : {}),
        ...(value.uncertainty ? { uncertainty: value.uncertainty } : {}),
        ...(value.overallUncertainty !== undefined ? { overallUncertainty: value.overallUncertainty } : {}),
      },
      ...overrides,
    },
  };
}

function reservation(value = candidate(), overrides = {}) {
  return {
    reservationId: "00000000-0000-4000-8000-000000000001", status: "pending", pollId: null,
    candidateId: `candidate-${value.id}`, internshipId: value.id, title: value.role,
    normalizedTitle: value.role.toLowerCase(), titleGroup: "abcdef", modelVersion: value.modelVersion,
    selectionMethod: "uncertainty", candidate: value,
    createdAt: "2026-12-12T18:00:00Z", updatedAt: "2026-12-12T18:00:00Z",
    expiresAt: "2026-12-12T18:30:00Z", ...overrides,
  };
}

function feedback(overrides = {}) {
  return {
    submissionId: "10000000-0000-4000-8000-000000000001", pollId: "poll-1",
    reservationId: "00000000-0000-4000-8000-000000000001", internshipId: "i1",
    company: "Example", title: "Software Intern i1", applicationUrl: "https://example.test/i1",
    modelVersion: "v1", originalClassifications: ["software_engineering"],
    selectionMethod: "uncertainty", pollOpenedAt: "2026-12-12T18:00:00Z",
    pollClosedAt: "2026-12-13T18:00:00Z", validVoters: 3,
    categoryVotes: Object.fromEntries(CATEGORIES.map(category => [category, category === "software_engineering" ? 3 : 0])),
    noneOfAboveVotes: 0, invalidBallots: 0, ...overrides,
  };
}

function feedbackResult(overrides = {}) {
  return {
    feedbackId: "10000000-0000-4000-8000-000000000001", state: "accepted_training",
    partition: "training", resolvedLabels: 9, labels: labels(), reasons: [], idempotent: false,
    ...overrides,
  };
}

function stored(value, sequence, postedAt = "2026-12-12T18:00:00Z") {
  return {
    deliveryId: `jobs:digest:${value.id}`, sequence, postedAt, cycleId: "cycle",
    messageId: "digest", channelId: "jobs", candidate: value,
  };
}

function coordinatorConfig(overrides = {}) {
  return {
    postsPerPoll: 7, candidateMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    historicalCandidateAgeDays: 30, statusStaleMs: 120000,
    pollChannelId: "polls", eventPageSize: 100, adminChannelId: "admin",
    retryBaseMs: 1000, retryMaxMs: 10000, ...overrides,
  };
}

function postedPoll(id = "poll-1") {
  return {
    messageId: id, channelId: "polls", guildId: "guild",
    answerMapping: Object.fromEntries(ANSWERS.map(([, key], index) => [String(index + 1), key])),
    openedAt: "2026-12-12T18:00:00Z", expiresAt: "2026-12-13T18:00:00Z",
  };
}

test("learning API emits exact schemas, injects authorization, validates every operation, and never exposes the secret", async () => {
  const calls = [];
  const selected = reservation();
  const responses = {
    learning_candidate: selected,
    learning_candidate_confirm: { ...selected, status: "confirmed", pollId: "poll-1" },
    learning_candidate_cancel: { ...selected, status: "cancelled" },
    learning_feedback: feedbackResult(), learning_status: status(),
    learning_enable: { enabled: true, changed: true }, learning_disable: { enabled: false, changed: true },
    learning_train: { jobId: "job", snapshotId: "snapshot", state: "queued" },
    learning_models: { activeModel: "v1", previousModels: [], models: [{ modelVersion: "v1", state: "active" }] },
    learning_promote: { activeModelVersion: "v2", previousModelVersion: "v1" },
    learning_rollback: { activeModelVersion: "v1", previousModelVersion: "v2" },
    learning_feedback_review: { feedbackId: "f1", state: "accepted", partition: "training" },
    learning_events: { events: [{ id: "1", type: "training_started", createdAt: "2026-12-12T18:00:00Z", data: {} }], nextCursor: "1" },
  };
  const client = { request: async (tag, data) => {
    calls.push({ tag, data });
    return { tag, success: true, data: responses[tag] };
  } };
  const api = createLearningAPI({ mlClient: client, managementToken: "top-secret" });
  await api.selectCandidate([candidate()]);
  await api.confirmCandidate(selected.reservationId, "poll-1");
  await api.cancelCandidate(selected.reservationId);
  await api.feedback(feedback());
  await api.getStatus();
  await api.setEnabled(true); await api.setEnabled(false); await api.train(); await api.models();
  await api.promote("v2"); await api.rollback("v1");
  await api.review({ feedbackId: "f1", action: "correct", labels: labels(), reason: "verified" });
  await api.events("0", 100);
  assert.deepEqual(calls[0].data, { candidates: [candidate()] });
  for (const call of calls.filter(item => ["learning_enable", "learning_disable", "learning_train",
    "learning_promote", "learning_rollback", "learning_feedback_review"].includes(item.tag))) {
    assert.equal(call.data.authorization, "top-secret");
  }
  assert.equal(JSON.stringify(calls).includes("top-secret"), true, "secret is transport-only");
  const missing = createLearningAPI({ mlClient: client });
  await assert.rejects(async () => missing.train(), error => error.code === "MANAGEMENT_TOKEN_MISSING" && !error.message.includes("top-secret"));
  const malformed = createLearningAPI({ mlClient: { request: async tag => ({ tag, success: true, data: {} }) } });
  await assert.rejects(malformed.getStatus(), error => error.code === "INVALID_LEARNING_RESPONSE");
  const rejected = createLearningAPI({ mlClient: { request: async () => {
    throw Object.assign(new Error("denied"), { code: "ML_SERVER_ERROR", details: { serverCode: "UNAUTHORIZED" } });
  } } });
  await assert.rejects(rejected.getStatus(), error => error.code === "UNAUTHORIZED");
});

test("learning configuration has conservative validated defaults and keeps authorization out of ordinary settings", () => {
  const config = loadLearningConfig({}, { ML_LEARNING_MANAGEMENT_TOKEN: "secret" }, { defaultChannelId: "polls" });
  assert.equal(config.postsPerPoll, 10);
  assert.equal(config.pollDurationHours, 24);
  assert.equal(config.candidateMaxAgeMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(config.pollChannelId, "polls");
  assert.equal(config.managementToken, "secret");
  assert.throws(() => loadLearningConfig({ voterPageSize: 101 }, {}, { defaultChannelId: "x" }), /voterPageSize/);
  assert.throws(() => loadLearningConfig({ feedbackIntervalMs: 1 }, {}, { defaultChannelId: "x" }), /feedbackIntervalMs/);
  assert.throws(() => loadLearningConfig({ maximumSimultaneousPolls: 1 }, {}, { defaultChannelId: "x" }), /unlimited/);
  assert.throws(() => loadLearningConfig({ unknownPolicy: true }, {}, { defaultChannelId: "x" }), /Unsupported/);
});

test("state store persists atomically, serializes concurrent changes, restores backup, and refuses silent corruption reset", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-state-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const store = createLearningStateStore({ filePath });
  await store.initialize();
  await Promise.all(Array.from({ length: 10 }, () => store.update(state => { state.postCounter += 1; })));
  assert.equal((await store.read()).postCounter, 10);
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).postCounter, 10);
  await store.update(state => { state.postCounter = 11; });
  fs.writeFileSync(filePath, "{");
  const restored = createLearningStateStore({ filePath });
  assert.equal((await restored.initialize()).postCounter, 10, "backup restores the last committed predecessor");
  fs.writeFileSync(filePath, "{");
  fs.writeFileSync(`${filePath}.bak`, "{");
  await assert.rejects(createLearningStateStore({ filePath }).initialize(), LearningStateCorruptionError);
});

test("native poll payload uses ten unbiased options, multi-select, no mentions, and persists returned answer IDs", () => {
  const payload = pollPayload(candidate(), 24, "nonce");
  assert.equal(payload.poll.answers.length, 10);
  assert.equal(payload.poll.allowMultiselect, true);
  assert.equal(payload.poll.duration, 24);
  assert.deepEqual(payload.allowedMentions.parse, []);
  assert.equal(payload.content.includes("0.9"), false);
  assert.equal(payload.content.includes("uncertainty"), false);
  const answers = new Map(ANSWERS.map(([text], index) => [index + 21, { id: index + 21, text }]));
  const mapping = answerMapping({ poll: { allowMultiselect: true, answers } });
  assert.equal(mapping["21"], "software_engineering");
  assert.equal(mapping["30"], "none_of_the_above");
});

test("vote collection paginates all final voters and reconstructs valid multi-select ballots without retaining IDs", async () => {
  function answer(id, voterList) {
    return {
      id, voteCount: voterList.length,
      voters: { fetch: async ({ after, limit }) => {
        const start = after ? voterList.findIndex(user => user.id === after) + 1 : 0;
        return new Map(voterList.slice(start, start + limit).map(user => [user.id, user]));
      } },
    };
  }
  const users = Object.fromEntries(["a", "b", "c", "d", "bot"].map(id => [id, { id, bot: id === "bot" }]));
  const pollAnswers = new Map([
    [11, answer(11, [users.a, users.b, users.d, users.bot])],
    [12, answer(12, [users.a, users.d])],
    [20, answer(20, [users.c, users.d])],
  ]);
  const collector = createVoteCollector({ pageSize: 2, memberEligibility: async user => user.id !== "left" });
  const aggregate = await collector.collect({ poll: { resultsFinalized: true, answers: pollAnswers } }, {
    guildId: "guild", answerMapping: { 11: "software_engineering", 12: "machine_learning_ai", 20: "none_of_the_above" },
  });
  assert.equal(aggregate.validVoters, 3);
  assert.equal(aggregate.categoryVotes.software_engineering, 2);
  assert.equal(aggregate.categoryVotes.machine_learning_ai, 1);
  assert.equal(aggregate.noneOfAboveVotes, 1);
  assert.equal(aggregate.invalidBallots, 1);
  assert.equal(JSON.stringify(aggregate).includes("a"), true, "category names may contain a; voter IDs are not fields");
  assert.deepEqual(Object.keys(aggregate), ["validVoters", "categoryVotes", "noneOfAboveVotes", "invalidBallots"]);
  pollAnswers.get(11).voteCount = 99;
  await assert.rejects(collector.collect({ poll: { resultsFinalized: true, answers: pollAnswers } }, {
    guildId: "guild", answerMapping: { 11: "software_engineering", 12: "machine_learning_ai", 20: "none_of_the_above" },
  }), error => error.code === "INCONSISTENT_VOTER_RESULTS");
});

test("feedback construction preserves reservation evidence, complete maps, stable identity, and multi-select totals", () => {
  const selected = reservation(candidate());
  const payload = buildFeedback({
    reservation: selected, messageId: "poll-1", openedAt: "2026-12-12T18:00:00Z",
  }, {
    validVoters: 2,
    categoryVotes: Object.fromEntries(CATEGORIES.map(category => [category,
      ["software_engineering", "machine_learning_ai"].includes(category) ? 2 : 0])),
    noneOfAboveVotes: 0, invalidBallots: 1,
  }, { submissionId: "stable", closedAt: "2026-12-13T18:00:00Z" });
  assert.equal(payload.submissionId, "stable");
  assert.equal(payload.modelVersion, "v1");
  assert.deepEqual(payload.originalClassifications, ["software_engineering"]);
  assert.equal(Object.keys(payload.categoryVotes).length, 9);
  assert.equal(Object.values(payload.categoryVotes).reduce((a, b) => a + b, 0), 4);
});

test("metadata eligibility excludes legacy and malformed ML evidence but accepts genuine abstentions", () => {
  const internship = { id: "i", company: "C", role: "R", applicationUrl: "https://e.test", locations: [] };
  assert.equal(eligibleCandidate({ internship, classification: { identity: "i", ml: null } }), null);
  assert.equal(eligibleCandidate({ internship, classification: { identity: "i", ml: {
    status: "classified", categories: [], modelVersion: "v1",
  } } }), null);
  const abstention = eligibleCandidate({ internship, classification: { identity: "i", ml: {
    status: "zero_feature_abstention", categories: [], modelVersion: "v1",
    learningMetadata: { zeroFeatureAbstention: true },
  } } });
  assert.equal(abstention.status, "zero_feature_abstention");
  assert.equal("probabilities" in abstention, false);
});

test("integrated digest-to-poll-to-final-feedback flow is durable, retry-safe, and restart-safe", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-flow-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  let feedbackOnline = false;
  let feedbackCalls = 0;
  const selected = reservation();
  const api = {
    getStatus: async () => status(),
    selectCandidate: async candidates => { assert.equal(candidates.length, 10); return { ...selected, candidate: candidates[0] }; },
    confirmCandidate: async (id, pollId) => ({ ...selected, candidate: candidate("i0"), status: "confirmed", pollId }),
    cancelCandidate: async () => selected,
    feedback: async () => {
      feedbackCalls += 1;
      if (!feedbackOnline) throw Object.assign(new Error("offline"), { code: "ML_CONNECTION_FAILED", transient: true });
      return feedbackResult();
    },
    events: async after => ({ events: [], nextCursor: after || "0" }),
  };
  const posted = {
    messageId: "poll-1", channelId: "polls", guildId: "guild",
    answerMapping: Object.fromEntries(ANSWERS.map(([, key], index) => [String(index + 1), key])),
    openedAt: "2026-12-12T18:00:00Z", expiresAt: "2026-12-13T18:00:00Z",
  };
  let finalized = false;
  const pollService = {
    post: mock.fn(async () => posted), findByNonce: async () => null,
    fetchMessage: async () => ({ poll: { resultsFinalized: finalized, expiresAt: new Date(posted.expiresAt) } }),
    send: mock.fn(async () => {}),
  };
  const aggregate = {
    validVoters: 3,
    categoryVotes: Object.fromEntries(CATEGORIES.map(category => [category, category === "software_engineering" ? 3 : 0])),
    noneOfAboveVotes: 0, invalidBallots: 0,
  };
  const voteCollector = { collect: mock.fn(async () => aggregate) };
  const config = {
    postsPerPoll: 10, candidateMaxAgeMs: 604800000, statusStaleMs: 120000,
    pollChannelId: "polls", eventPageSize: 100, adminChannelId: "admin",
    retryBaseMs: 1000, retryMaxMs: 10000,
  };
  const coordinator = createLearningCoordinator({ api, store, pollService, voteCollector, config,
    clock: () => new Date("2026-12-12T18:00:00Z") });
  const entries = Array.from({ length: 10 }, (_, index) => {
    const value = candidate(`i${index}`);
    return { internship: value, classification: { identity: value.id, ml: {
      status: value.status, categories: value.categories, modelVersion: value.modelVersion,
      probabilities: value.probabilities, uncertainty: value.uncertainty,
      overallUncertainty: value.overallUncertainty,
    } } };
  });
  await coordinator.recordDigestDelivery({ message: { id: "digest", channelId: "jobs", createdAt: new Date("2026-12-12T18:00:00Z") }, channelId: "jobs", entries });
  const poll = await coordinator.maybeSchedule();
  assert.equal(poll.messageId, "poll-1");
  assert.equal((await store.read()).postCounter, 0);
  finalized = true;
  await coordinator.reconcile();
  await coordinator.deliverFeedback();
  assert.equal(Object.keys((await store.read()).feedbackQueue).length, 1, "outage preserves feedback");
  feedbackOnline = true;
  await store.update(state => { Object.values(state.feedbackQueue)[0].nextAttemptAt = "2026-12-12T18:00:00Z"; });
  await coordinator.deliverFeedback();
  const delivered = await store.read();
  assert.equal(Object.keys(delivered.feedbackQueue).length, 0);
  assert.equal(Object.values(delivered.polls)[0].state, "feedback_delivered");
  assert.equal(feedbackCalls, 2);
  const restarted = createLearningCoordinator({ api, store: createLearningStateStore({ filePath: path.join(directory, "state.json") }),
    pollService, voteCollector, config, clock: () => new Date("2026-12-12T18:00:00Z") });
  await restarted.reconcile();
  await restarted.deliverFeedback();
  assert.equal(feedbackCalls, 2, "restart does not resubmit acknowledged feedback");
});

test("scheduler preserves progress at nine posts, deduplicates deliveries, honors mute, and serializes concurrent opportunities", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-schedule-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  let muted = false;
  let selections = 0;
  const first = candidate("i0");
  const api = {
    getStatus: async () => status(),
    selectCandidate: async () => { selections += 1; return reservation(first); },
    confirmCandidate: async (id, pollId) => reservation(first, { status: "confirmed", pollId }),
  };
  const posted = {
    messageId: "poll-1", channelId: "polls", guildId: "guild",
    answerMapping: Object.fromEntries(ANSWERS.map(([, key], index) => [String(index + 1), key])),
    openedAt: "2026-12-12T18:00:00Z", expiresAt: "2026-12-13T18:00:00Z",
  };
  const coordinator = createLearningCoordinator({ api, store,
    pollService: { post: async () => posted }, voteCollector: {}, isMuted: async () => muted,
    config: { postsPerPoll: 10, candidateMaxAgeMs: 604800000, statusStaleMs: 120000,
      pollChannelId: "polls", retryBaseMs: 1000, retryMaxMs: 10000 },
    clock: () => new Date("2026-12-12T18:00:00Z") });
  const entry = index => {
    const value = candidate(`i${index}`);
    return { internship: value, classification: { identity: value.id, ml: value } };
  };
  await coordinator.recordDigestDelivery({ message: { id: "d1", channelId: "jobs" }, channelId: "jobs",
    entries: Array.from({ length: 9 }, (_, index) => entry(index)) });
  assert.equal((await store.read()).postCounter, 9);
  await coordinator.recordDigestDelivery({ message: { id: "d1", channelId: "jobs" }, channelId: "jobs",
    entries: Array.from({ length: 9 }, (_, index) => entry(index)) });
  assert.equal((await store.read()).postCounter, 9, "duplicate successful-delivery event is ignored");
  muted = true;
  await coordinator.recordDigestDelivery({ message: { id: "d2", channelId: "jobs" }, channelId: "jobs", entries: [entry(9)] });
  await assert.rejects(coordinator.maybeSchedule(), error => error.code === "BOT_MUTED");
  assert.equal((await store.read()).postCounter, 10);
  muted = false;
  const results = await Promise.all([coordinator.maybeSchedule(), coordinator.maybeSchedule(), coordinator.maybeSchedule()]);
  assert.equal(selections, 1);
  assert.ok(results.every(result => result.messageId === "poll-1"));
});

test("posting-intent reconciliation finds an already-created Discord poll and confirms it without replacement", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-posting-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  const selected = reservation();
  await store.update(state => {
    state.polls.local = {
      localId: "local", nonce: "stable", channelId: "polls", reservation: selected,
      state: "posting", confirmationState: "not_started", messageId: null, guildId: null,
      answerMapping: null, openedAt: null, expiresAt: null, submissionId: null,
      cycleAdvanced: false, manual: false, snapshotSequence: 0,
      createdAt: "2026-12-12T18:00:00Z", updatedAt: "2026-12-12T18:00:00Z",
      retry: null, lastError: null,
    };
  });
  const posted = {
    messageId: "existing-poll", channelId: "polls", guildId: "guild",
    answerMapping: Object.fromEntries(ANSWERS.map(([, key], index) => [String(index + 1), key])),
    openedAt: "2026-12-12T18:00:00Z", expiresAt: "2026-12-13T18:00:00Z",
  };
  let confirms = 0;
  const coordinator = createLearningCoordinator({
    api: { confirmCandidate: async (id, pollId) => { confirms += 1; return reservation(candidate(), { status: "confirmed", pollId }); } },
    store,
    pollService: { findByNonce: async () => posted, post: async () => assert.fail("must not create replacement") },
    voteCollector: {},
    config: { candidateMaxAgeMs: 604800000, retryBaseMs: 1000, retryMaxMs: 10000 },
    clock: () => new Date("2026-12-12T18:05:00Z"),
  });
  await coordinator.reconcile();
  const recovered = (await store.read()).polls.local;
  assert.equal(recovered.messageId, "existing-poll");
  assert.equal(recovered.state, "active");
  assert.equal(confirms, 1);
});

test("lifecycle events are durably queued before cursor advancement and notification failures recover", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-events-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  const event = { id: "1", type: "training_completed", createdAt: "2026-12-12T18:00:00Z", data: { modelVersion: "v2" } };
  let sends = 0;
  let online = false;
  const coordinator = createLearningCoordinator({
    api: { events: async after => after === "0" ? { events: [event], nextCursor: "1" } : { events: [], nextCursor: after } },
    store,
    pollService: { send: async () => { sends += 1; if (!online) throw new Error("Discord unavailable"); } },
    voteCollector: {},
    config: { eventPageSize: 100, adminChannelId: "admin", retryBaseMs: 1000, retryMaxMs: 10000 },
    clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  await coordinator.retrieveEvents();
  let state = await store.read();
  assert.equal(state.eventCursor, "1");
  assert.ok(state.notifications["event:1"]);
  await coordinator.retrieveEvents();
  assert.equal(Object.keys((await store.read()).notifications).length, 1);
  await coordinator.deliverNotifications();
  assert.equal(sends, 1);
  state = await store.read();
  assert.ok(state.notifications["event:1"]);
  online = true;
  await store.update(next => { next.notifications["event:1"].nextAttemptAt = "2026-12-12T18:00:00Z"; });
  await coordinator.deliverNotifications();
  assert.equal(Object.keys((await store.read()).notifications).length, 0);
});

test("owner-only learning command routes management operations and rejects unauthorized users", async () => {
  const helpers = require("../../services/tests/helpers/unit");
  const command = helpers.load(helpers.bot + "services/commands/learnCommand.js");
  const unauthorized = helpers.message({ author: { id: "stranger" } });
  await command.execute(unauthorized, {}, {}, [], {});
  assert.match(unauthorized.reply.mock.calls[0].arguments[0], /not authorized/);
  const learning = {
    getStatus: mock.fn(async () => ({ backend: status(), statusSyncedAt: "now", activePolls: 1,
      candidatePoolSize: 2, postCounter: 3, threshold: 10, pendingConfirmations: 0,
      pendingFeedback: 0, deadLetters: 0, pendingNotifications: 0, lastError: null })),
    setEnabled: mock.fn(async enabled => ({ enabled, changed: true })),
    createManualPoll: mock.fn(async () => ({ messageId: "poll" })),
    train: mock.fn(async () => ({ jobId: "job", snapshotId: "snapshot" })),
    getModels: mock.fn(async () => ({ activeModel: "v1", previousModels: [], models: [] })),
    promote: mock.fn(async () => ({ activeModelVersion: "v2" })),
    rollback: mock.fn(async () => ({ activeModelVersion: "v1" })),
    review: mock.fn(async value => ({ feedbackId: value.feedbackId, state: "rejected", partition: null })),
  };
  const message = helpers.message();
  for (const args of [["status"], ["enable"], ["disable"], ["poll"], ["train"], ["models"],
    ["promote", "v2"], ["rollback", "v1"], ["review", "f1", "reject", "bad evidence"]]) {
    await command.execute(message, { user: { id: "bot" } }, {}, args, { learning });
  }
  assert.equal(learning.setEnabled.mock.callCount(), 2);
  assert.equal(learning.createManualPoll.mock.callCount(), 1);
  assert.equal(learning.train.mock.callCount(), 1);
  assert.equal(learning.review.mock.callCount(), 1);
});

test("zero-vote finalized polls produce a complete submit-ready aggregate", async () => {
  const answers = new Map(ANSWERS.map(([, canonical], index) => [index + 1, {
    id: index + 1,
    voteCount: 0,
    voters: { fetch: async () => new Map() },
    canonical,
  }]));
  const collector = createVoteCollector({ memberEligibility: async () => true });
  const aggregate = await collector.collect({ poll: { resultsFinalized: true, answers } }, {
    guildId: "guild",
    answerMapping: Object.fromEntries(ANSWERS.map(([, canonical], index) => [String(index + 1), canonical])),
  });
  assert.equal(aggregate.validVoters, 0);
  assert.equal(aggregate.noneOfAboveVotes, 0);
  assert.equal(Object.keys(aggregate.categoryVotes).length, 9);
  assert.ok(Object.values(aggregate.categoryVotes).every(value => value === 0));
});

test("permanent feedback rejection preserves evidence in dead letters without payload mutation", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-dead-letter-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  const payload = feedback();
  await store.update(state => {
    state.polls.poll = { localId: "poll", state: "feedback_queued", channelId: "channel" };
    state.feedbackQueue[payload.submissionId] = {
      submissionId: payload.submissionId, localPollId: "poll", payload,
      attempts: 0, nextAttemptAt: "2026-12-12T18:00:00Z", createdAt: "2026-12-12T18:00:00Z", lastError: null,
    };
  });
  const coordinator = createLearningCoordinator({
    api: { feedback: async () => { throw Object.assign(new Error("mismatch"), { code: "RESERVATION_MISMATCH" }); } },
    store, pollService: {}, voteCollector: {},
    config: { retryBaseMs: 1000, retryMaxMs: 10000 },
    clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  await coordinator.deliverFeedback();
  const state = await store.read();
  assert.equal(Object.keys(state.feedbackQueue).length, 0);
  assert.deepEqual(state.deadLetters[payload.submissionId].payload, payload);
  assert.equal(state.polls.poll.state, "requires_review");
});

test("definitively deleted polls are cancelled while disabled backend status blocks new reservations", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-deleted-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  const selected = reservation(candidate(), { status: "confirmed", pollId: "gone" });
  await store.update(state => {
    state.polls.poll = {
      localId: "poll", state: "active", confirmationState: "confirmed", messageId: "gone",
      channelId: "polls", guildId: "guild", reservation: selected,
    };
    state.candidatePool.push({ sequence: 1, postedAt: "2026-12-12T18:00:00Z", candidate: candidate() });
    state.postCounter = 10;
  });
  let cancellations = 0;
  const api = {
    getStatus: async () => status({ enabled: false }),
    cancelCandidate: async () => { cancellations += 1; return selected; },
    selectCandidate: async () => assert.fail("disabled learning must not reserve"),
  };
  const unknown = Object.assign(new Error("Unknown Message"), { code: 10008 });
  const coordinator = createLearningCoordinator({
    api, store, pollService: { fetchMessage: async () => { throw unknown; } }, voteCollector: {},
    config: { postsPerPoll: 10, candidateMaxAgeMs: 604800000, statusStaleMs: 1,
      retryBaseMs: 1000, retryMaxMs: 10000 },
    clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  await coordinator.reconcile();
  assert.equal((await store.read()).polls.poll.state, "cancelled");
  assert.equal(cancellations, 1);
  await assert.rejects(coordinator.createManualPoll(), error => error.code === "LEARNING_DISABLED");
});

test("automatic polls keep current-cycle behavior while retaining unpolled historical candidates", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-auto-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  const selections = [];
  const api = {
    getStatus: async () => status(),
    selectCandidate: async candidates => {
      selections.push(candidates);
      return reservation(candidates[0]);
    },
    confirmCandidate: async (id, pollId) => reservation(candidate("i0"), { status: "confirmed", pollId }),
  };
  const coordinator = createLearningCoordinator({
    api, store, pollService: { post: async () => postedPoll() }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  const entries = Array.from({ length: 7 }, (_, index) => {
    const value = candidate(`i${index}`);
    return { internship: value, classification: { identity: value.id, ml: value } };
  });
  await coordinator.recordDigestDelivery({ message: { id: "digest", channelId: "jobs" }, entries });
  await coordinator.maybeSchedule();
  const state = await store.read();
  assert.equal(selections.length, 1);
  assert.equal(selections[0].length, 7, "automatic selection uses only the current cycle");
  assert.equal(state.postCounter, 0);
  assert.equal(state.candidatePool.length, 0);
  assert.deepEqual(state.historicalCandidatePool.map(item => item.candidate.id).sort(),
    ["i1", "i2", "i3", "i4", "i5", "i6"]);
});

test("manual poll combines and deduplicates pools and historical selection preserves automatic progress", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-manual-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  await store.update(state => {
    state.deliverySequence = 5;
    state.postCounter = 5;
    state.candidatePool = [stored(candidate("current-1"), 4), stored(candidate("current-2"), 5)];
    state.historicalCandidatePool = [
      stored(candidate("current-1"), 4), stored(candidate("historical"), 3),
    ];
  });
  let submitted;
  const selected = candidate("historical");
  const coordinator = createLearningCoordinator({
    api: {
      getStatus: async () => status(),
      selectCandidate: async candidates => { submitted = candidates; return reservation(selected); },
      confirmCandidate: async (id, pollId) => reservation(selected, { status: "confirmed", pollId }),
    },
    store, pollService: { post: async () => postedPoll("manual-history") }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  const poll = await coordinator.createManualPoll();
  assert.equal(poll.candidateSource, "historical");
  assert.deepEqual(submitted.map(item => item.id), ["current-1", "current-2", "historical"]);
  const state = await store.read();
  assert.equal(state.postCounter, 5);
  assert.deepEqual(state.candidatePool.map(item => item.candidate.id), ["current-1", "current-2"]);
  assert.equal(state.historicalCandidatePool.some(item => item.candidate.id === "historical"), false);
});

test("manual poll succeeds from retained history after an automatic reset", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-after-auto-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  await store.update(state => {
    state.deliverySequence = 7;
    state.historicalCandidatePool = [stored(candidate("historical"), 6)];
  });
  const selected = candidate("historical");
  const coordinator = createLearningCoordinator({
    api: {
      getStatus: async () => status(), selectCandidate: async candidates => {
        assert.deepEqual(candidates.map(item => item.id), ["historical"]);
        return reservation(selected);
      },
      confirmCandidate: async (id, pollId) => reservation(selected, { status: "confirmed", pollId }),
    },
    store, pollService: { post: async () => postedPoll("manual-retained") }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  assert.equal((await coordinator.createManualPoll()).messageId, "manual-retained");
});

test("manual current-cycle selection retains the existing cycle-consumption behavior", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-current-manual-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  const first = candidate("current-1");
  await store.update(state => {
    state.deliverySequence = 2; state.postCounter = 2;
    state.candidatePool = [stored(first, 1), stored(candidate("current-2"), 2)];
    state.historicalCandidatePool = [...state.candidatePool];
  });
  const coordinator = createLearningCoordinator({
    api: {
      getStatus: async () => status(), selectCandidate: async () => reservation(first),
      confirmCandidate: async (id, pollId) => reservation(first, { status: "confirmed", pollId }),
    },
    store, pollService: { post: async () => postedPoll("manual-current") }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  const poll = await coordinator.createManualPoll();
  assert.equal(poll.candidateSource, "current");
  const state = await store.read();
  assert.equal(state.postCounter, 0);
  assert.equal(state.candidatePool.length, 0);
  assert.deepEqual(state.historicalCandidatePool.map(item => item.candidate.id), ["current-2"]);
});

test("historical eligibility removes polled, expired, and incomplete candidates safely", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-filter-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  const used = candidate("used");
  await store.update(state => {
    state.historicalCandidatePool = [
      stored(used, 1),
      stored(candidate("expired"), 2, "2026-10-01T00:00:00Z"),
      { ...stored(candidate("incomplete"), 3), candidate: { id: "incomplete" } },
    ];
    state.polls.used = { messageId: "existing", state: "feedback_delivered", reservation: reservation(used) };
  });
  const coordinator = createLearningCoordinator({
    api: { getStatus: async () => status(), selectCandidate: async () => assert.fail("no candidate should be submitted") },
    store, pollService: {}, voteCollector: {}, config: coordinatorConfig(),
    clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  await assert.rejects(coordinator.createManualPoll(), error =>
    error.code === "NO_FRONTEND_CANDIDATES" && error.details.historicalCandidates === 0);
  assert.equal((await store.read()).historicalCandidatePool.length, 0);
});

test("historical candidates survive restart and v1 state migrates without losing durable work", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-migration-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const legacy = initialState("2026-12-12T18:00:00Z");
  legacy.schemaVersion = 1;
  delete legacy.historicalCandidatePool;
  legacy.postCounter = 4;
  legacy.deliverySequence = 4;
  legacy.candidatePool = [stored(candidate("legacy-current"), 4)];
  legacy.polls.active = { messageId: "active", state: "active", reservation: reservation(candidate("active")) };
  legacy.feedbackQueue.pending = { payload: { preserved: true } };
  legacy.deadLetters.dead = { payload: { preserved: true } };
  legacy.eventCursor = "9";
  legacy.notifications.notice = { content: "preserved" };
  fs.writeFileSync(filePath, `${JSON.stringify(legacy)}\n`);
  const migratedStore = createLearningStateStore({ filePath });
  const migrated = await migratedStore.initialize();
  assert.equal(migrated.schemaVersion, SCHEMA_VERSION);
  assert.equal(migrated.postCounter, 4);
  assert.deepEqual(migrated.historicalCandidatePool, legacy.candidatePool);
  assert.deepEqual(migrated.polls, legacy.polls);
  assert.deepEqual(migrated.feedbackQueue, legacy.feedbackQueue);
  assert.deepEqual(migrated.deadLetters, legacy.deadLetters);
  assert.equal(migrated.eventCursor, "9");
  assert.deepEqual(migrated.notifications, legacy.notifications);
  const restarted = await createLearningStateStore({ filePath }).initialize();
  assert.deepEqual(restarted.historicalCandidatePool, legacy.candidatePool);
});

test("failed creation and backend rejection preserve both candidate pools", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const store = createLearningStateStore({ filePath });
  await store.initialize();
  const current = stored(candidate("current"), 1);
  const historical = stored(candidate("historical"), 0);
  await store.update(state => {
    state.deliverySequence = 1; state.postCounter = 1;
    state.candidatePool = [current]; state.historicalCandidatePool = [current, historical];
  });
  let cancelled = 0;
  const postFailure = Object.assign(new Error("Discord unavailable"), { discordSendAttempted: false });
  const coordinator = createLearningCoordinator({
    api: {
      getStatus: async () => status(), selectCandidate: async () => reservation(candidate("historical")),
      cancelCandidate: async value => { cancelled += 1; return reservation(candidate("historical"), { reservationId: value, status: "cancelled" }); },
    },
    store, pollService: { post: async () => { throw postFailure; } }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  await assert.rejects(coordinator.createManualPoll(), /Discord unavailable/);
  let state = await store.read();
  assert.equal(cancelled, 1);
  assert.equal(state.postCounter, 1);
  assert.equal(state.candidatePool.length, 1);
  assert.equal(state.historicalCandidatePool.length, 2);

  const rejected = createLearningCoordinator({
    api: {
      getStatus: async () => status(), selectCandidate: async () => {
        throw Object.assign(new Error("none eligible"), { code: "NO_ELIGIBLE_CANDIDATE" });
      },
    },
    store, pollService: {}, voteCollector: {}, config: coordinatorConfig(),
    clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  await assert.rejects(rejected.createManualPoll(), error => error.code === "NO_ELIGIBLE_CANDIDATE");
  state = await store.read();
  assert.equal(state.candidatePool.length, 1);
  assert.equal(state.historicalCandidatePool.length, 2);
});

test("automatic and manual poll creation share one creation lock", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-history-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  await store.initialize();
  const value = candidate("current");
  await store.update(state => {
    state.deliverySequence = 7; state.postCounter = 7;
    state.candidatePool = [stored(value, 7)]; state.historicalCandidatePool = [...state.candidatePool];
  });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let selections = 0;
  const coordinator = createLearningCoordinator({
    api: {
      getStatus: async () => status(),
      selectCandidate: async () => { selections += 1; await blocked; return reservation(value); },
      confirmCandidate: async (id, pollId) => reservation(value, { status: "confirmed", pollId }),
    },
    store, pollService: { post: async () => postedPoll("automatic") }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-12T18:00:00Z"),
  });
  const automatic = coordinator.maybeSchedule();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(coordinator.createManualPoll(), error => error.code === "POLL_CREATION_IN_PROGRESS");
  release();
  await automatic;
  assert.equal(selections, 1);
  assert.equal(Object.keys((await store.read()).polls).length, 1);
});

test("learning command reports expected poll conditions and status without throwing", async () => {
  const helpers = require("../../services/tests/helpers/unit");
  const command = helpers.load(helpers.bot + "services/commands/learnCommand.js");
  const baseStatus = {
    backend: status(), statusSyncedAt: "now", activePolls: 2,
    candidatePoolSize: 3, currentCandidatePoolSize: 3, historicalCandidatePoolSize: 4,
    postCounter: 5, threshold: 7, pendingConfirmations: 0, pendingFeedback: 0,
    deadLetters: 0, pendingNotifications: 0, lastError: null,
  };
  assert.match(command.formatStatus(baseStatus), /Current-Cycle Candidates: 3/);
  assert.match(command.formatStatus(baseStatus), /Historical Candidates Available for Manual Polling: 4/);
  const cases = [
    [Object.assign(new Error("empty"), { code: "NO_FRONTEND_CANDIDATES" }), /5\/7[\s\S]*Historical candidates available: 4[\s\S]*Active polls: 2/],
    [Object.assign(new Error("disabled"), { code: "LEARNING_DISABLED" }), /disabled by the backend/],
    [Object.assign(new Error("rejected"), { code: "NO_ELIGIBLE_CANDIDATE" }), /backend rejected all/],
    [Object.assign(new Error("busy"), { code: "POLL_CREATION_IN_PROGRESS" }), /already in progress/],
    [Object.assign(new Error("offline"), { code: "ML_CONNECTION_FAILED", transient: true }), /temporarily unavailable/],
  ];
  for (const [error, pattern] of cases) {
    const message = helpers.message();
    const learning = {
      createManualPoll: async () => { throw error; },
      getStatus: async () => baseStatus,
    };
    await command.execute(message, {}, {}, ["poll"], { learning });
    assert.match(message.reply.mock.calls[0].arguments[0], pattern);
  }
});

test("historical retention configuration validates default, environment precedence, and range", () => {
  assert.equal(loadLearningConfig({}, {}, { defaultChannelId: "polls" }).historicalCandidateAgeDays, 30);
  assert.equal(loadLearningConfig({ historicalCandidateAgeDays: 45 }, {}, {
    defaultChannelId: "polls",
  }).historicalCandidateAgeDays, 45);
  assert.equal(loadLearningConfig({ historicalCandidateAgeDays: 45 }, {
    LEARNING_HISTORICAL_CANDIDATE_AGE_DAYS: "60",
  }, { defaultChannelId: "polls" }).historicalCandidateAgeDays, 60);
  for (const value of ["0", "3651", "1.5", "invalid"]) {
    assert.throws(() => loadLearningConfig({}, {
      LEARNING_HISTORICAL_CANDIDATE_AGE_DAYS: value,
    }, { defaultChannelId: "polls" }), /LEARNING_HISTORICAL_CANDIDATE_AGE_DAYS/);
  }
  assert.throws(() => loadLearningConfig({ historicalCandidateAgeDays: 0 }, {}, {
    defaultChannelId: "polls",
  }), /learning\.historicalCandidateAgeDays/);
  assert.equal(MAX_HISTORICAL_CANDIDATES, 10_000);
});

test("historical pool is bounded to the newest ten thousand valid identities", () => {
  const historicalCandidatePool = Array.from(
    { length: MAX_HISTORICAL_CANDIDATES + 1 },
    (_, index) => stored(candidate(`bounded-${index}`), index + 1)
  );
  const available = availableHistoricalEntries(
    { historicalCandidatePool, polls: {} }, coordinatorConfig(),
    new Date("2026-12-12T18:00:00Z")
  );
  assert.equal(available.length, MAX_HISTORICAL_CANDIDATES);
  assert.equal(available[0].candidate.id, "bounded-1");
  assert.equal(available.at(-1).candidate.id, `bounded-${MAX_HISTORICAL_CANDIDATES}`);
});

test("manual delivery registers genuine ML and abstention history without automatic progress", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-manual-delivery-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const store = createLearningStateStore({ filePath });
  let backendCalls = 0;
  const coordinator = createLearningCoordinator({
    api: { selectCandidate: async () => { backendCalls += 1; } }, store,
    pollService: {}, voteCollector: {}, config: coordinatorConfig(),
    clock: () => new Date("2026-12-14T12:00:00Z"),
  });
  const qualified = candidate("qualified");
  const legacy = candidate("legacy");
  const zero = candidate("zero", {
    status: "zero_feature_abstention", categories: [], probabilities: undefined,
    uncertainty: undefined, overallUncertainty: undefined,
  });
  await coordinator.recordManualDelivery({
    message: { id: "manual-message", channelId: "jobs", createdAt: new Date("2026-12-14T12:00:00Z") },
    entries: [
      deliveryEntry(qualified),
      deliveryEntry(legacy, { source: "legacy", ml: null }),
      deliveryEntry(zero, { source: "legacy", ml: {
        status: zero.status, categories: [], modelVersion: zero.modelVersion,
        learningMetadata: { zeroFeatureAbstention: true },
      } }),
    ],
  });
  const state = await store.read();
  assert.equal(state.postCounter, 0);
  assert.equal(state.deliverySequence, 0);
  assert.equal(state.candidatePool.length, 0);
  assert.deepEqual(state.historicalCandidatePool.map(item => item.candidate.id), ["qualified", "zero"]);
  assert.deepEqual(state.historicalCandidatePool[0].candidate.probabilities, qualified.probabilities);
  assert.deepEqual(state.historicalCandidatePool[0].candidate.uncertainty, qualified.uncertainty);
  assert.equal(state.historicalCandidatePool[0].candidate.modelVersion, "v1");
  assert.equal("probabilities" in state.historicalCandidatePool[1].candidate, false);
  assert.equal(backendCalls, 0, "registration performs no backend selection request");
  const snapshot = await coordinator.getStatus();
  assert.equal(snapshot.historicalCandidatePoolSize, 2);
  assert.equal(snapshot.currentCandidatePoolSize, 0);
  assert.equal(snapshot.postCounter, 0);
  assert.equal(snapshot.activePolls, 0);
  const restarted = await createLearningStateStore({ filePath }).initialize();
  assert.equal(restarted.historicalCandidatePool.length, 2);
});

test("manual deduplication does not refresh retention and later scheduled delivery still counts", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-manual-dedup-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  let now = new Date("2026-12-01T12:00:00Z");
  const coordinator = createLearningCoordinator({
    api: {}, store, pollService: {}, voteCollector: {}, config: coordinatorConfig(),
    clock: () => now,
  });
  const original = candidate("shared", { modelVersion: "v1" });
  await coordinator.recordManualDelivery({ message: { id: "manual-1", channelId: "jobs", createdAt: now },
    entries: [deliveryEntry(original)] });
  now = new Date("2026-12-02T12:00:00Z");
  await coordinator.recordManualDelivery({ message: { id: "manual-2", channelId: "jobs", createdAt: now },
    entries: [deliveryEntry(original)] });
  let state = await store.read();
  assert.equal(state.historicalCandidatePool.length, 1);
  assert.equal(state.historicalCandidatePool[0].postedAt, "2026-12-01T12:00:00.000Z");

  now = new Date("2026-12-03T12:00:00Z");
  const refreshed = candidate("shared", { modelVersion: "v2" });
  await coordinator.recordDigestDelivery({ message: { id: "scheduled", channelId: "jobs", createdAt: now },
    entries: [deliveryEntry(refreshed)] });
  state = await store.read();
  assert.equal(state.postCounter, 1);
  assert.equal(state.candidatePool.length, 1, "historical membership does not block scheduled-cycle entry");
  assert.equal(state.historicalCandidatePool.length, 1);
  assert.equal(state.historicalCandidatePool[0].postedAt, "2026-12-01T12:00:00.000Z");
  assert.equal(state.historicalCandidatePool[0].candidate.modelVersion, "v2");
});

test("concurrent manual and scheduled delivery batches serialize without losing updates", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-manual-concurrency-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  const coordinator = createLearningCoordinator({
    api: {}, store, pollService: {}, voteCollector: {}, config: coordinatorConfig(),
    clock: () => new Date("2026-12-14T12:00:00Z"),
  });
  await Promise.all([
    coordinator.recordManualDelivery({ message: { id: "m1", channelId: "jobs" },
      entries: [deliveryEntry(candidate("manual-1"))] }),
    coordinator.recordManualDelivery({ message: { id: "m2", channelId: "jobs" },
      entries: [deliveryEntry(candidate("manual-2"))] }),
    coordinator.recordDigestDelivery({ message: { id: "scheduled", channelId: "jobs" },
      entries: [deliveryEntry(candidate("automatic"))] }),
  ]);
  const state = await store.read();
  assert.equal(state.postCounter, 1);
  assert.equal(state.deliverySequence, 1);
  assert.deepEqual(state.candidatePool.map(item => item.candidate.id), ["automatic"]);
  assert.deepEqual(state.historicalCandidatePool.map(item => item.candidate.id).sort(),
    ["automatic", "manual-1", "manual-2"]);
});

test("two manual five-candidate batches feed the existing backend selector without automatic progress", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-manual-workflow-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createLearningStateStore({ filePath: path.join(directory, "state.json") });
  let submitted;
  const selected = candidate("manual-0");
  const coordinator = createLearningCoordinator({
    api: {
      getStatus: async () => status(),
      selectCandidate: async candidates => { submitted = candidates; return reservation(selected); },
      confirmCandidate: async (id, pollId) => reservation(selected, { status: "confirmed", pollId }),
    },
    store, pollService: { post: async () => postedPoll("manual-workflow") }, voteCollector: {},
    config: coordinatorConfig(), clock: () => new Date("2026-12-14T12:00:00Z"),
  });
  for (let batch = 0; batch < 2; batch += 1) {
    const entries = Array.from({ length: 5 }, (_, index) =>
      deliveryEntry(candidate(`manual-${batch * 5 + index}`)));
    await coordinator.recordManualDelivery({
      message: { id: `cs-${batch}`, channelId: "jobs" }, entries,
    });
  }
  let state = await store.read();
  assert.equal(state.historicalCandidatePool.length, 10);
  assert.equal(state.postCounter, 0);
  assert.equal(state.candidatePool.length, 0);
  await coordinator.createManualPoll();
  assert.equal(submitted.length, 10);
  assert.deepEqual(submitted.map(item => item.id), Array.from({ length: 10 }, (_, index) => `manual-${index}`));
  state = await store.read();
  assert.equal(state.postCounter, 0);
  assert.equal(state.candidatePool.length, 0);
});

test("combined candidate request bounding respects backend count and default frame budgets", () => {
  const oversized = Array.from({ length: MAX_HISTORICAL_CANDIDATES + 100 }, (_, index) => ({
    candidate: { ...candidate(`request-${index}`), role: `Intern ${index} ${"x".repeat(1500)}` },
  }));
  const bounded = boundedCandidateEntries(oversized);
  const payloadBytes = Buffer.byteLength(JSON.stringify({
    tag: "learning_candidate", data: { candidates: bounded.map(item => item.candidate) },
  }), "utf8");
  assert.ok(bounded.length <= MAX_HISTORICAL_CANDIDATES);
  assert.ok(payloadBytes <= MAX_CANDIDATE_REQUEST_BYTES);
  assert.ok(bounded.length > 0);
});
