"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { selectDigestInternships, sampleWithoutReplacement } = require("../../services/digestSelection");
const { createLegacyInternshipId } = require("../../services/internshipFilter");

const defaults = {
  limit: 7,
  minimumCategories: { cs: 2, ee: 1, me: 1 },
  randomCandidatePoolSize: 20,
};

function job(id, fields = ["general"], date = 100, source = "ml", overrides = {}) {
  const internship = {
    id, company: `Company ${id}`, role: "Engineering Intern", location: "Austin, TX",
    locations: ["Austin, TX"], applicationUrl: `https://example.com/${id}`, datePosted: date,
    ...overrides,
  };
  return {
    internship, identity: id, fields, source,
    ml: { status: "classified", categories: [] },
    fallback: { occurred: source === "legacy", scope: source === "legacy" ? "batch" : null, reason: null },
  };
}

function result(items) {
  return { source: "ml", classifications: items, diagnostics: {} };
}

function select(items, options = {}) {
  return selectDigestInternships({
    classification: result(items), sentInternships: options.sentInternships || [],
    config: options.config || defaults, random: options.random || (() => 0),
  });
}

test("default digest selects seven unique records and satisfies CS, EE, and ME minimums", () => {
  const items = [
    job("cs1", ["general", "cs"], 100), job("cs2", ["general", "cs"], 99),
    job("ee", ["general", "ee"], 98), job("me", ["general", "me"], 97),
    ...Array.from({ length: 8 }, (_, index) => job(`other${index}`, ["general", "ce"], 90 - index)),
  ];
  const selected = select(items);
  assert.equal(selected.internships.length, 7);
  assert.equal(new Set(selected.internships.map(item => item.id)).size, 7);
  assert.ok(selected.diagnostics.achievedMinimums.cs >= 2);
  assert.ok(selected.diagnostics.achievedMinimums.ee >= 1);
  assert.ok(selected.diagnostics.achievedMinimums.me >= 1);
});

test("two multi-label records satisfy all four quota counts without extra quota allocations", () => {
  const selected = select([
    job("a", ["general", "cs", "ee"], 100),
    job("b", ["general", "cs", "me"], 99),
    ...Array.from({ length: 6 }, (_, index) => job(`fill${index}`, ["general", "ce"], 90 - index)),
  ]);
  assert.equal(selected.diagnostics.quotaSelectionCount, 2);
  assert.deepEqual(selected.diagnostics.achievedMinimums, { cs: 2, ee: 1, me: 1 });
  assert.equal(selected.internships.length, 7);
});

test("bounded allocation defeats a naive newest-first greedy overlap choice", () => {
  const selected = select([
    job("cs-new", ["general", "cs"], 103),
    job("cs-next", ["general", "cs"], 102),
    job("overlap", ["general", "cs", "ee", "me"], 101),
    ...Array.from({ length: 6 }, (_, index) => job(`fill${index}`, ["general"], 90 - index)),
  ]);
  assert.equal(selected.diagnostics.quotaSelectionCount, 2);
  assert.ok(selected.internships.some(item => item.id === "overlap"));
  assert.deepEqual(selected.diagnostics.unmetMinimums, {});
});

test("quota choices prefer newer records and missing categories do not cancel the digest", () => {
  const selected = select([
    job("cs-new", ["general", "cs"], 200), job("cs-old", ["general", "cs"], 100),
    job("ee-new", ["general", "ee"], 190), job("ee-old", ["general", "ee"], 90),
    ...Array.from({ length: 5 }, (_, index) => job(`fill${index}`, ["general"], 80 - index)),
  ]);
  assert.ok(selected.internships.some(item => item.id === "cs-new"));
  assert.ok(selected.internships.some(item => item.id === "ee-new"));
  assert.equal(selected.diagnostics.unmetMinimums.me, 1);
  assert.equal(selected.internships.length, 7);
});

test("random remainder is sampled without replacement from only the configured newest pool", () => {
  const items = Array.from({ length: 30 }, (_, index) =>
    job(`j${index}`, ["general"], 1000 - index)
  );
  const selected = select(items, {
    config: { limit: 7, minimumCategories: {}, randomCandidatePoolSize: 20 },
    random: () => 0.999,
  });
  assert.equal(new Set(selected.internships.map(item => item.id)).size, 7);
  assert.ok(selected.internships.every(item => Number(item.id.slice(1)) < 20));
  assert.deepEqual(sampleWithoutReplacement([1, 2, 3], 3, () => 0), [1, 2, 3]);
  assert.throws(() => sampleWithoutReplacement([1], 1, () => 1), RangeError);
});

test("source and legacy history identities exclude records without reintroducing them", () => {
  const source = job("source", ["general", "cs"], 100);
  const legacy = job("legacy", ["general", "ee"], 99);
  const savedLegacy = { ...legacy.internship, id: undefined };
  const selected = select([source, legacy, job("fresh", ["general", "me"], 98)], {
    sentInternships: ["source", createLegacyInternshipId(savedLegacy)],
  });
  assert.deepEqual(selected.internships.map(item => item.id), ["fresh"]);
});

test("US eligibility, inactive-only categories, and duplicate identities are excluded", () => {
  const selected = select([
    job("foreign", ["general", "cs"], 100, "ml", { location: "Toronto, Canada", locations: ["Toronto, Canada"] }),
    job("inactive", [], 99),
    job("same", ["general", "cs"], 98),
    job("same", ["general", "ee"], 97),
  ]);
  assert.deepEqual(selected.internships.map(item => item.id), ["same"]);
});

test("fewer than seven and empty candidate sets are returned honestly", () => {
  assert.equal(select([job("one", ["general", "cs"], 1)]).internships.length, 1);
  const empty = select([]);
  assert.deepEqual(empty.internships, []);
  assert.equal(empty.sourceLabel, null);
});

test("custom limits, minimums, and pools are honored", () => {
  const selected = select([
    job("bm", ["general", "bm"], 10),
    ...Array.from({ length: 9 }, (_, index) => job(`g${index}`, ["general"], 9 - index)),
  ], { config: { limit: 3, minimumCategories: { bm: 1 }, randomCandidatePoolSize: 2 } });
  assert.equal(selected.internships.length, 3);
  assert.equal(selected.diagnostics.achievedMinimums.bm, 1);
  assert.ok(selected.internships.every(item => ["bm", "g0", "g1"].includes(item.id)));
});

test("invalid digest configurations and RNG values are rejected clearly", () => {
  for (const config of [
    { ...defaults, limit: 0 }, { ...defaults, limit: 26 },
    { ...defaults, randomCandidatePoolSize: 0 },
    { ...defaults, minimumCategories: { cyber: 1 } },
    { ...defaults, minimumCategories: { cs: -1 } },
    { ...defaults, minimumCategories: { cs: 8 } },
  ]) assert.throws(() => select([], { config }));
});

test("group order and newest-first ordering are deterministic and multi-label records appear once", () => {
  const multi = job("multi", ["general", "cs", "ee"], 50);
  const selected = select([
    job("other", ["general"], 200), job("bm", ["general", "bm"], 100),
    job("me", ["general", "me"], 110), job("ce", ["general", "ce"], 120),
    job("ee", ["general", "ee"], 130), multi, job("cs-new", ["general", "cs"], 140),
  ]);
  assert.deepEqual(selected.groups.map(group => group.field), ["cs", "ee", "me", "ce", "bm", "general"]);
  assert.deepEqual(selected.groups[0].entries.map(entry => entry.internship.id), ["cs-new", "multi"]);
  assert.equal(selected.entries.filter(entry => entry.internship.id === "multi").length, 1);
  assert.deepEqual(selected.entries.find(entry => entry.internship.id === "multi").fieldLabels, ["CS", "EE"]);
});

test("classification source labels reflect displayed ML, legacy, and mixed records only", () => {
  assert.equal(select([job("m", ["general"], 1, "ml")]).sourceLabel, "Classification: Machine Learning");
  assert.equal(select([job("l", ["general"], 1, "legacy")]).sourceLabel, "Classification: Keyword-Based");
  assert.equal(select([
    job("m", ["general"], 2, "ml"), job("l", ["general"], 1, "legacy"),
  ]).sourceLabel, "Classification: Machine Learning + Keyword-Based");
  assert.equal(select([
    job("shown", ["general"], 2, "ml"), job("hidden", [], 1, "legacy"),
  ]).sourceLabel, "Classification: Machine Learning");
});
