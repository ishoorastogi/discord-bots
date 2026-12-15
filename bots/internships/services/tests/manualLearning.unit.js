"use strict";

const { test } = require("node:test");
const { CATEGORIES } = require("../../learning/constants");
const { assert, mock, load, bot, job, message } = require("./helpers/unit");

const commandsDirectory = bot + "services/commands/";
const maps = () => Object.fromEntries(CATEGORIES.map((category, index) => [category, index / 10]));

function classification(internship, overrides = {}) {
  return {
    internship,
    identity: internship.id,
    fields: ["general", "cs"],
    source: "ml",
    ml: {
      status: "classified", categories: ["software_engineering"], modelVersion: "v-manual",
      probabilities: maps(), uncertainty: maps(), overallUncertainty: 0.9,
    },
    fallback: { occurred: false, scope: null, reason: null },
    ...overrides,
  };
}

for (const [name, field] of [
  ["latest", ""], ["cs", "CS"], ["ce", "CE"], ["ee", "EE"], ["me", "ME"], ["bm", "BM"],
]) {
  test(`/${name} registers only the successfully delivered detailed ML classification`, async () => {
    const internship = job({ id: `${name}-job` });
    const entry = classification(internship);
    const detailed = { internships: [internship], classifications: [entry],
      classification: { source: "ml", classifications: [entry] } };
    const getDetailed = mock.fn(async () => detailed);
    const retrieval = {
      [`getCurrent${field}InternshipsDetailed`]: getDetailed,
      [`getCurrent${field}Internships`]: mock.fn(async () => [internship]),
    };
    const replacements = { [bot + "services/getCurrentInternships.js"]: retrieval };
    if (name !== "latest") {
      replacements[bot + "services/runInternshipDigest.js"] = {
        getInternshipsToSend: async () => ({
          internshipsToSend: [internship], sentInternships: [], sentIds: new Set(),
        }),
        saveShownInternships: mock.fn(async () => {}),
      };
    }
    const command = load(`${commandsDirectory}${name}Command.js`, replacements);
    const sent = { id: `message-${name}`, channelId: "jobs", createdAt: new Date("2026-12-14T12:00:00Z") };
    const msg = message({ reply: mock.fn(async () => sent) });
    const recordManualDelivery = mock.fn(async () => {});
    await command.execute(msg, {}, {}, [], { learning: { recordManualDelivery } });
    assert.equal(getDetailed.mock.callCount(), 1, "the existing classification result is reused");
    assert.equal(msg.reply.mock.callCount(), 1);
    assert.deepEqual(recordManualDelivery.mock.calls[0].arguments[0], {
      message: sent, channelId: "jobs", entries: [{ internship, classification: entry }],
    });
    assert.deepEqual(entry.ml.probabilities, maps());
    assert.deepEqual(entry.ml.uncertainty, maps());
    assert.equal(entry.ml.modelVersion, "v-manual");
  });
}

test("manual delivery adapter registers only the confirmed delivered subset", async () => {
  const adapter = load(bot + "services/manualLearningDelivery.js");
  const first = job({ id: "first" });
  const second = job({ id: "second" });
  const firstEntry = classification(first);
  const secondEntry = classification(second);
  const recordManualDelivery = mock.fn(async () => {});
  const sent = { id: "partial", channelId: "jobs" };
  const count = await adapter.registerManualLearningDelivery({
    learning: { recordManualDelivery }, message: sent, internships: [second],
    detailed: { classification: { classifications: [firstEntry, secondEntry] } },
  });
  assert.equal(count, 1);
  assert.deepEqual(recordManualDelivery.mock.calls[0].arguments[0].entries, [
    { internship: second, classification: secondEntry },
  ]);
});

test("failed Discord delivery never registers and registration failure does not resend or block history", async () => {
  const internship = job({ id: "failure" });
  const entry = classification(internship);
  const detailed = { internships: [internship], classifications: [entry],
    classification: { source: "ml", classifications: [entry] } };
  const saveShownInternships = mock.fn(async () => {});
  const command = load(commandsDirectory + "csCommand.js", {
    [bot + "services/getCurrentInternships.js"]: {
      getCurrentCSInternshipsDetailed: async () => detailed,
      getCurrentCSInternships: async () => [internship],
    },
    [bot + "services/runInternshipDigest.js"]: {
      getInternshipsToSend: async () => ({
        internshipsToSend: [internship], sentInternships: [], sentIds: new Set(),
      }),
      saveShownInternships,
    },
  });
  const recordManualDelivery = mock.fn(async () => { throw new Error("state unavailable"); });
  const failedReply = message({ reply: mock.fn(async () => { throw new Error("Discord failed"); }) });
  await assert.rejects(command.execute(failedReply, {}, {}, [], {
    learning: { recordManualDelivery },
  }), /Discord failed/);
  assert.equal(recordManualDelivery.mock.callCount(), 0);
  assert.equal(saveShownInternships.mock.callCount(), 0);

  const sent = { id: "delivered", channelId: "jobs" };
  const successfulReply = message({ reply: mock.fn(async () => sent) });
  await command.execute(successfulReply, {}, {}, [], { learning: { recordManualDelivery } });
  assert.equal(successfulReply.reply.mock.callCount(), 1, "registration failure must not resend");
  assert.equal(saveShownInternships.mock.callCount(), 1, "sent history still advances");
});
