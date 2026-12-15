"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  CATEGORY_FIELDS,
  ML_CATEGORIES,
  mapMLCategories,
} = require("../categoryMapping");
const { classifyLegacyInternship, classifyLegacyBatch } = require("../legacyAdapter");
const legacy = require("../../services/internshipFilter");

test("category mapping recognizes all nine categories and activates exactly seven", () => {
  assert.equal(ML_CATEGORIES.length, 9);
  assert.deepEqual(Object.keys(CATEGORY_FIELDS), ML_CATEGORIES);
  assert.deepEqual(CATEGORY_FIELDS.cybersecurity, []);
  assert.deepEqual(CATEGORY_FIELDS.information_technology_systems, []);
  assert.equal(ML_CATEGORIES.filter(category => CATEGORY_FIELDS[category].length > 0).length, 7);
});

test("category mapping covers general, CS, and each engineering field", () => {
  for (const category of ["software_engineering", "machine_learning_ai", "data_science_analytics"]) {
    assert.deepEqual(mapMLCategories([category]).fields, ["general", "cs"]);
  }
  assert.deepEqual(mapMLCategories(["computer_engineering"]).fields, ["general", "ce"]);
  assert.deepEqual(mapMLCategories(["electrical_engineering"]).fields, ["general", "ee"]);
  assert.deepEqual(mapMLCategories(["mechanical_engineering"]).fields, ["general", "me"]);
  assert.deepEqual(mapMLCategories(["biomedical_engineering"]).fields, ["general", "bm"]);
});

test("category mapping preserves multi-label and inactive-category semantics", () => {
  assert.deepEqual(
    mapMLCategories(["electrical_engineering", "computer_engineering"]).fields,
    ["general", "ce", "ee"]
  );
  assert.deepEqual(mapMLCategories(["cybersecurity"]).fields, []);
  assert.deepEqual(mapMLCategories(["information_technology_systems"]).fields, []);
  assert.deepEqual(
    mapMLCategories(["software_engineering", "cybersecurity"]).fields,
    ["general", "cs"]
  );
  assert.deepEqual(
    mapMLCategories(["software_engineering", "software_engineering"]),
    { categories: ["software_engineering"], fields: ["general", "cs"], unknownCategories: [] }
  );
  assert.deepEqual(mapMLCategories(["unknown"]), {
    categories: [], fields: [], unknownCategories: ["unknown"],
  });
});

function expectedFields(internship) {
  const general = legacy.isEngineeringInternship(internship);
  return [
    ["general", general],
    ["cs", legacy.isCSInternship(internship)],
    ["ce", legacy.isCEInternship(internship)],
    ["ee", general && legacy.isEEInternship(internship)],
    ["me", legacy.isMEInternship(internship)],
    ["bm", general && legacy.isBMInternship(internship)],
  ].filter(([, matched]) => matched).map(([field]) => field);
}

test("legacy adapter exactly composes the existing exported predicates", () => {
  const internships = [
    { role: "Software Engineering Intern" },
    { role: "Computer Engineering Co-op" },
    { role: "Electrical Hardware Engineer Intern" },
    { role: "Mechanical HVAC Intern" },
    { role: "Biomedical Engineering Intern" },
    { role: "Accounting Intern" },
    { role: "Cyber Security Intern" },
  ];
  assert.deepEqual(
    classifyLegacyBatch(internships).map(result => result.fields),
    internships.map(expectedFields)
  );
  for (const internship of internships) {
    assert.deepEqual(classifyLegacyInternship(internship).fields, expectedFields(internship));
  }
});

test("legacy adapter preserves EE/BM gating, broad CE behavior, and ME independence", () => {
  assert.deepEqual(classifyLegacyInternship({ role: "PCB Intern" }).fields, []);
  assert.deepEqual(classifyLegacyInternship({ role: "Prosthetics Intern" }).fields, ["ce"]);
  assert.deepEqual(classifyLegacyInternship({ role: "HVAC Intern" }).fields, ["me"]);
  const broad = classifyLegacyInternship({ role: "Biomedical Engineering Intern" }).fields;
  assert.ok(broad.includes("general"));
  assert.ok(broad.includes("ce"));
  assert.ok(broad.includes("bm"));
});
