"use strict";

const RETRIEVAL_FIELDS = Object.freeze(["general", "cs", "ce", "ee", "me", "bm"]);

const CATEGORY_FIELDS = Object.freeze({
  software_engineering: Object.freeze(["general", "cs"]),
  machine_learning_ai: Object.freeze(["general", "cs"]),
  data_science_analytics: Object.freeze(["general", "cs"]),
  cybersecurity: Object.freeze([]),
  electrical_engineering: Object.freeze(["general", "ee"]),
  mechanical_engineering: Object.freeze(["general", "me"]),
  biomedical_engineering: Object.freeze(["general", "bm"]),
  information_technology_systems: Object.freeze([]),
  computer_engineering: Object.freeze(["general", "ce"]),
});

const ML_CATEGORIES = Object.freeze(Object.keys(CATEGORY_FIELDS));
const ML_CATEGORY_SET = new Set(ML_CATEGORIES);

function isKnownMLCategory(category) {
  return typeof category === "string" && ML_CATEGORY_SET.has(category);
}

/** Maps ML categories to active retrieval fields without discarding recognized inactive categories. */
function mapMLCategories(categories) {
  if (!Array.isArray(categories)) {
    throw new TypeError("ML categories must be an array");
  }
  const recognizedCategories = [];
  const unknownCategories = [];
  const seenCategories = new Set();
  const fields = new Set();

  for (const category of categories) {
    if (!isKnownMLCategory(category)) {
      if (!unknownCategories.includes(category)) unknownCategories.push(category);
      continue;
    }
    if (seenCategories.has(category)) continue;
    seenCategories.add(category);
    recognizedCategories.push(category);
    for (const field of CATEGORY_FIELDS[category]) fields.add(field);
  }

  return {
    categories: recognizedCategories,
    fields: RETRIEVAL_FIELDS.filter(field => fields.has(field)),
    unknownCategories,
  };
}

module.exports = {
  CATEGORY_FIELDS,
  ML_CATEGORIES,
  RETRIEVAL_FIELDS,
  isKnownMLCategory,
  mapMLCategories,
};
