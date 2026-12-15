"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createClassificationCoordinator } = require("../coordinator");

const silentLogger = { info() {}, warn() {} };

function internship(id, role = "Software Engineering Intern", overrides = {}) {
  return {
    id,
    company: "Example",
    role,
    location: "Austin, TX",
    locations: ["Austin, TX"],
    applicationUrl: `https://example.test/${id || "missing"}`,
    datePosted: 1_800_000_000,
    ...overrides,
  };
}

function result(id, status = "classified", categories = ["software_engineering"]) {
  return { id, status, categories };
}

function mockClient(handler, enabled = true) {
  const calls = [];
  return {
    calls,
    config: { maxBatchSize: 10_000 },
    isEnabled: () => enabled,
    request: async (tag, data) => {
      calls.push({ tag, data });
      return handler(tag, data, calls.length);
    },
  };
}

function coordinator(client, logger = silentLogger) {
  return createClassificationCoordinator({ mlClient: client, logger, now: () => 100 });
}

test("ML is primary and maps valid out-of-order multi-label results by identifier", async () => {
  const inputs = [internship("a"), internship("b", "Electrical Engineer Intern")];
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: [
      result(data[1].id, "classified", ["electrical_engineering", "computer_engineering"]),
      result(data[0].id, "classified", ["software_engineering", "cybersecurity"]),
    ],
  }));
  const output = await coordinator(client).classifyInternships(inputs);
  assert.equal(output.source, "ml");
  assert.deepEqual(output.classifications.map(item => item.fields), [
    ["general", "cs"], ["general", "ce", "ee"],
  ]);
  assert.deepEqual(output.classifications.map(item => item.internship), inputs);
  assert.ok(output.classifications.every(item => !item.fallback.occurred));
  assert.equal(output.diagnostics.validML, 2);
  assert.equal(client.calls.length, 1);
});

test("classification submits international records without mutating normalized input", async () => {
  const input = internship("international", "Software Intern", {
    location: "Toronto, Canada",
    locations: ["Toronto, Canada"],
    datePosted: undefined,
  });
  const original = structuredClone(input);
  const client = mockClient((_tag, data) => {
    assert.equal(data.length, 1);
    assert.equal(data[0].location, "Toronto, Canada");
    assert.equal(data[0].datePosted, 0);
    return { tag: "internship", success: true, data: [result(data[0].id)] };
  });
  const output = await coordinator(client).classifyInternships([input]);
  assert.equal(output.source, "ml");
  assert.deepEqual(input, original);
  assert.equal(output.classifications[0].internship, input);
});

test("no_categories is a valid ML decision and does not invoke legacy classification", async () => {
  const input = internship("a", "Software Engineering Intern");
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: [result(data[0].id, "no_categories", [])],
  }));
  const output = await coordinator(client).classifyInternships([input]);
  assert.equal(output.classifications[0].source, "ml");
  assert.deepEqual(output.classifications[0].fields, []);
  assert.equal(output.classifications[0].ml.status, "no_categories");
  assert.equal(output.diagnostics.noCategories, 1);
});

test("zero-feature abstention falls back only that record and preserves ML metadata", async () => {
  const inputs = [internship("a"), internship("b", "Mechanical Engineering Intern")];
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: [
      result(data[0].id),
      result(data[1].id, "zero_feature_abstention", []),
    ],
  }));
  const output = await coordinator(client).classifyInternships(inputs);
  assert.equal(output.source, "mixed");
  assert.equal(output.classifications[0].source, "ml");
  assert.equal(output.classifications[1].source, "legacy");
  assert.equal(output.classifications[1].ml.status, "zero_feature_abstention");
  assert.equal(output.classifications[1].fallback.reason, "zero_feature_abstention");
  assert.equal(output.diagnostics.individualLegacyFallbacks, 1);
});

test("continuous-learning metadata is preserved completely without changing retrieval classification", async () => {
  const input = internship("learning");
  const values = Object.fromEntries([
    "software_engineering", "machine_learning_ai", "data_science_analytics", "cybersecurity",
    "electrical_engineering", "mechanical_engineering", "biomedical_engineering",
    "information_technology_systems", "computer_engineering",
  ].map((category, index) => [category, index / 10]));
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true, data: [{
      ...result(data[0].id), modelVersion: "model-v3", probabilities: values,
      uncertainty: values, overallUncertainty: 0.8,
    }],
  }));
  const output = await coordinator(client).classifyInternships([input]);
  assert.equal(output.classifications[0].source, "ml");
  assert.equal(output.classifications[0].ml.modelVersion, "model-v3");
  assert.deepEqual(output.classifications[0].ml.probabilities, values);
  assert.deepEqual(output.classifications[0].ml.uncertainty, values);
  assert.equal(output.classifications[0].ml.overallUncertainty, 0.8);
});

test("genuine zero-feature metadata is retained without fabricated maps", async () => {
  const input = internship("abstain", "Mechanical Engineering Intern");
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true, data: [{
      ...result(data[0].id, "zero_feature_abstention", []), modelVersion: "model-v3",
      learningMetadata: { zeroFeatureAbstention: true },
    }],
  }));
  const output = await coordinator(client).classifyInternships([input]);
  assert.equal(output.classifications[0].source, "legacy");
  assert.equal(output.classifications[0].ml.modelVersion, "model-v3");
  assert.deepEqual(output.classifications[0].ml.learningMetadata, { zeroFeatureAbstention: true });
  assert.equal("probabilities" in output.classifications[0].ml, false);
});

test("disabled ML uses full-batch legacy without making a request", async () => {
  const client = mockClient(() => assert.fail("request must not run"), false);
  const output = await coordinator(client).classifyInternships([
    internship("a"), internship("b", "Accounting Intern"),
  ]);
  assert.equal(output.source, "legacy");
  assert.equal(client.calls.length, 0);
  assert.equal(output.diagnostics.fullBatchLegacyFallbacks, 2);
  assert.equal(output.diagnostics.fullBatchFallbackReason, "ml_disabled");
});

test("complete request and envelope failures use full-batch legacy", async () => {
  for (const failure of [
    Object.assign(new Error("refused"), { code: "ML_CONNECTION_FAILED" }),
    Object.assign(new Error("timeout"), { code: "ML_REQUEST_TIMEOUT" }),
    Object.assign(new Error("server"), { code: "ML_SERVER_ERROR" }),
    Object.assign(new Error("json"), { code: "ML_MALFORMED_JSON" }),
  ]) {
    const client = mockClient(() => { throw failure; });
    const output = await coordinator(client).classifyInternships([internship("a")]);
    assert.equal(output.source, "legacy");
    assert.equal(output.diagnostics.fullBatchFallbackReason, failure.code);
    assert.equal(output.classifications[0].fallback.scope, "batch");
  }
  const invalidEnvelope = mockClient(() => ({ tag: "wrong", success: true, data: [] }));
  const output = await coordinator(invalidEnvelope).classifyInternships([internship("a")]);
  assert.equal(output.diagnostics.fullBatchFallbackReason, "ML_INVALID_RESPONSE");
  const unreadable = mockClient(() => ({ tag: "internship", success: true, data: {} }));
  const unreadableOutput = await coordinator(unreadable).classifyInternships([internship("a")]);
  assert.equal(
    unreadableOutput.diagnostics.fullBatchFallbackReason,
    "ML_UNREADABLE_CLASSIFICATION_PAYLOAD"
  );
});

test("missing, duplicate, unexpected, and invalid individual results preserve valid peers", async () => {
  const inputs = ["a", "b", "c", "d", "e"].map(id => internship(id));
  const warnings = [];
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: [
      result(data[0].id),
      result(data[1].id), result(data[1].id),
      { id: data[2].id, status: "invented", categories: [] },
      { id: data[3].id, status: "classified", categories: ["unknown"] },
      result("unexpected"),
      { broken: true },
      // data[4] is missing
    ],
  }));
  const output = await coordinator(client, { info() {}, warn: message => warnings.push(message) })
    .classifyInternships(inputs);
  assert.equal(output.source, "mixed");
  assert.equal(output.classifications[0].source, "ml");
  assert.deepEqual(output.classifications.slice(1).map(item => item.source), [
    "legacy", "legacy", "legacy", "legacy",
  ]);
  assert.equal(output.diagnostics.duplicateResults, 1);
  assert.equal(output.diagnostics.invalidResults, 3);
  assert.equal(output.diagnostics.unexpectedResults, 1);
  assert.equal(output.diagnostics.missingResults, 1);
  assert.equal(warnings.length, 1);
});

test("invalid status/category combinations and malformed identifiable records fall back individually", async () => {
  const inputs = ["a", "b", "c", "d"].map(id => internship(id));
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: [
      { id: data[0].id, status: "classified", categories: [] },
      { id: data[1].id, status: "no_categories", categories: ["software_engineering"] },
      { id: data[2].id, status: "classified", categories: "bad" },
      { id: data[3].id, status: "classified", categories: ["software_engineering", "software_engineering"] },
    ],
  }));
  const output = await coordinator(client).classifyInternships(inputs);
  assert.equal(output.source, "legacy");
  assert.ok(output.classifications.every(item => item.fallback.scope === "individual"));
  assert.equal(output.diagnostics.invalidResults, 4);
  assert.equal(output.diagnostics.fullBatchLegacyFallbacks, 0);
});

test("missing IDs use stable legacy identity and ambiguous duplicate inputs fall back conservatively", async () => {
  const missing = internship(undefined, "Software Intern", {
    id: undefined,
    applicationUrl: "https://example.test/stable",
  });
  const duplicate1 = internship("duplicate", "Mechanical Engineering Intern", {
    applicationUrl: "https://example.test/same",
  });
  const duplicate2 = structuredClone(duplicate1);
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: data.map(item => result(item.id)),
  }));
  const output = await coordinator(client).classifyInternships([missing, duplicate1, duplicate2]);
  assert.equal(client.calls[0].data.length, 1);
  assert.ok(client.calls[0].data[0].id.includes("example|software intern"));
  assert.equal(output.classifications[0].source, "ml");
  assert.equal(output.classifications[1].fallback.reason, "ambiguous_input_identity");
  assert.equal(output.classifications[2].fallback.reason, "ambiguous_input_identity");
  assert.equal(output.classifications[1].internship, duplicate1);
  assert.equal(output.diagnostics.invalidInputIdentities, 2);
});

test("duplicate source IDs with distinct stable legacy identities are submitted safely", async () => {
  const inputs = [
    internship("duplicate", "Software Intern", { applicationUrl: "https://example.test/one" }),
    internship("duplicate", "Mechanical Intern", { applicationUrl: "https://example.test/two" }),
  ];
  const client = mockClient((_tag, data) => ({
    tag: "internship", success: true,
    data: data.map(item => result(item.id, "classified", ["software_engineering"])),
  }));
  const output = await coordinator(client).classifyInternships(inputs);
  assert.equal(client.calls[0].data.length, 2);
  assert.notEqual(client.calls[0].data[0].id, client.calls[0].data[1].id);
  assert.notEqual(output.classifications[0].identity, output.classifications[1].identity);
  assert.ok(output.classifications.every(item => item.source === "ml"));
});

test("empty input and invalid input are handled without ML activity", async () => {
  const client = mockClient(() => assert.fail("request must not run"));
  const instance = coordinator(client);
  const empty = await instance.classifyInternships([]);
  assert.deepEqual(empty.classifications, []);
  assert.equal(empty.source, "none");
  assert.equal(client.calls.length, 0);
  await assert.rejects(instance.classifyInternships(null), TypeError);
});

test("later calls automatically return to ML after a request failure", async () => {
  const client = mockClient((_tag, data, call) => {
    if (call === 1) throw Object.assign(new Error("offline"), { code: "ML_CONNECTION_FAILED" });
    return { tag: "internship", success: true, data: data.map(item => result(item.id)) };
  });
  const instance = coordinator(client);
  assert.equal((await instance.classifyInternships([internship("a")])).source, "legacy");
  assert.equal((await instance.classifyInternships([internship("a")])).source, "ml");
  assert.equal(client.calls.length, 2);
});

test("configured batch overflow falls back without truncation or splitting", async () => {
  const client = mockClient(() => assert.fail("oversized batch must not be submitted"));
  client.config.maxBatchSize = 1;
  const output = await coordinator(client).classifyInternships([internship("a"), internship("b")]);
  assert.equal(output.classifications.length, 2);
  assert.equal(output.diagnostics.fullBatchFallbackReason, "ml_batch_too_large");
  assert.equal(client.calls.length, 0);
});
