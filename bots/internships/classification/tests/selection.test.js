"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { selectInternships } = require("../selection");

function internship(id, datePosted, location = "Austin, TX", locations = [location]) {
  return {
    id, company: "Example", role: `${id} Intern`, location, locations,
    applicationUrl: `https://example.test/${id}`, datePosted,
  };
}

function classified(internship, fields, source = "ml") {
  return { internship, identity: internship.id, fields, source };
}

test("selection reuses US filtering, deduplication, newest-first ranking, and limits", () => {
  const old = internship("old", 10);
  const newest = internship("newest", 30);
  const middle = internship("middle", 20, "Toronto, Canada");
  const duplicate = { ...newest, role: "Duplicate source record" };
  const result = {
    classifications: [
      classified(old, ["general", "cs"]),
      classified(newest, ["general", "cs"]),
      classified(middle, ["general", "cs"]),
      classified(duplicate, ["general", "cs"], "legacy"),
    ],
  };
  assert.deepEqual(selectInternships(result, "general", 10), [newest, old]);
  assert.deepEqual(selectInternships(result, "cs", 1), [newest]);
});

test("selection preserves stable order for equal timestamps and original object references", () => {
  const first = internship("first", 20);
  const second = internship("second", 20);
  const output = selectInternships({
    classifications: [classified(first, ["me"]), classified(second, ["me"], "legacy")],
  }, "me", 5);
  assert.deepEqual(output, [first, second]);
  assert.equal(output[0], first);
  assert.equal(output[1], second);
});

test("selection supports multiple locations and every active retrieval field", () => {
  const mixedLocation = internship(
    "mixed", 10, "Toronto, Canada, Austin, TX", ["Toronto, Canada", "Austin, TX"]
  );
  for (const field of ["general", "cs", "ce", "ee", "me", "bm"]) {
    assert.deepEqual(selectInternships({
      classifications: [classified(mixedLocation, [field])],
    }, field, 5), [mixedLocation]);
  }
});

test("selection handles empty fields safely and validates field and limit", () => {
  assert.deepEqual(selectInternships({ classifications: [] }, "general", 5), []);
  assert.deepEqual(selectInternships({
    classifications: [classified(internship("none", 1), [])],
  }, "general", 5), []);
  assert.throws(() => selectInternships({ classifications: [] }, "cybersecurity", 5), RangeError);
  assert.throws(() => selectInternships({ classifications: [] }, "general", 0), RangeError);
});
