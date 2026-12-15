"use strict";

const { selectInternships } = require("../classification");
const { getInternshipIdentityKeys } = require("./internshipFilter");
const { getPostedTimestamp } = require("./internshipDateFormatter");
const {
  FIELD_LABELS,
  classificationSourceLabel,
  effectiveFieldLabels,
} = require("./classificationPresentation");

const DISPLAY_ORDER = Object.freeze(["cs", "ee", "me", "ce", "bm", "general"]);
const ACTIVE_FIELDS = new Set(DISPLAY_ORDER.slice(0, -1));

function validateDigestConfig(config) {
  if (!config || !Number.isInteger(config.limit) || config.limit <= 0 || config.limit > 25) {
    throw new RangeError("Digest limit must be an integer from 1 to 25");
  }
  if (!Number.isInteger(config.randomCandidatePoolSize) || config.randomCandidatePoolSize <= 0) {
    throw new RangeError("Digest random candidate pool size must be a positive integer");
  }
  if (!config.minimumCategories || typeof config.minimumCategories !== "object" ||
      Array.isArray(config.minimumCategories)) {
    throw new TypeError("Digest minimum categories must be an object");
  }
  for (const [field, minimum] of Object.entries(config.minimumCategories)) {
    if (!ACTIVE_FIELDS.has(field)) throw new RangeError(`Unsupported digest category: ${field}`);
    if (!Number.isInteger(minimum) || minimum < 0 || minimum > config.limit) {
      throw new RangeError(`Digest minimum for ${field} must be from 0 to the digest limit`);
    }
  }
  return config;
}

function identitySet(internships) {
  const result = new Set();
  for (const internship of internships || []) {
    for (const key of getInternshipIdentityKeys(internship)) result.add(key);
  }
  return result;
}

function isSent(sentKeys, internship) {
  for (const key of getInternshipIdentityKeys(internship)) {
    if (sentKeys.has(key)) return true;
  }
  return false;
}

function compareIndices(a, b) {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function betterSubset(candidate, existing) {
  if (!existing) return true;
  if (candidate.length !== existing.length) return candidate.length < existing.length;
  return compareIndices(candidate, existing) < 0;
}

function quotaSelection(candidates, metadata, minimumCategories, limit) {
  const fields = Object.keys(minimumCategories).filter(field => minimumCategories[field] > 0);
  if (fields.length === 0 || limit === 0) return [];
  const target = fields.map(field => minimumCategories[field]);
  let states = new Map([[target.map(() => 0).join(","), { counts: target.map(() => 0), indices: [] }]]);

  candidates.forEach((internship, candidateIndex) => {
    const classification = metadata.get(internship);
    const candidateFields = new Set(classification?.fields || []);
    const snapshot = [...states.values()];
    for (const state of snapshot) {
      if (state.indices.length >= limit) continue;
      const counts = state.counts.map((count, fieldIndex) =>
        candidateFields.has(fields[fieldIndex]) ? Math.min(target[fieldIndex], count + 1) : count
      );
      if (counts.every((count, index) => count === state.counts[index])) continue;
      const indices = [...state.indices, candidateIndex];
      const key = counts.join(",");
      if (betterSubset(indices, states.get(key)?.indices)) states.set(key, { counts, indices });
    }
  });

  const compareState = (a, b) => {
    const unitsA = a.counts.reduce((sum, count) => sum + count, 0);
    const unitsB = b.counts.reduce((sum, count) => sum + count, 0);
    if (unitsA !== unitsB) return unitsA - unitsB;
    const fullA = a.counts.filter((count, index) => count === target[index]).length;
    const fullB = b.counts.filter((count, index) => count === target[index]).length;
    if (fullA !== fullB) return fullA - fullB;
    if (a.indices.length !== b.indices.length) return b.indices.length - a.indices.length;
    return -compareIndices(a.indices, b.indices);
  };
  const best = [...states.values()].reduce((winner, state) =>
    compareState(state, winner) > 0 ? state : winner
  );
  return best.indices.map(index => candidates[index]);
}

function sampleWithoutReplacement(items, count, random) {
  const available = [...items];
  const selected = [];
  while (selected.length < count && available.length > 0) {
    const value = random();
    if (typeof value !== "number" || value < 0 || value >= 1) {
      throw new RangeError("Digest random-number generator must return a value from 0 through less than 1");
    }
    selected.push(available.splice(Math.floor(value * available.length), 1)[0]);
  }
  return selected;
}

function countMinimums(internships, metadata, minimumCategories) {
  const achieved = Object.fromEntries(Object.keys(minimumCategories).map(field => [field, 0]));
  for (const internship of internships) {
    const fields = new Set(metadata.get(internship)?.fields || []);
    for (const field of Object.keys(achieved)) if (fields.has(field)) achieved[field] += 1;
  }
  const unmet = {};
  for (const [field, minimum] of Object.entries(minimumCategories)) {
    if (achieved[field] < minimum) unmet[field] = minimum - achieved[field];
  }
  return { achieved, unmet };
}

function selectDigestInternships({ classification, sentInternships = [], config, random = Math.random }) {
  validateDigestConfig(config);
  if (!classification || !Array.isArray(classification.classifications)) {
    throw new TypeError("Digest selection requires a classification result");
  }
  const metadata = new Map(classification.classifications.map(item => [item.internship, item]));
  const rankedGeneral = classification.classifications.length === 0 ? [] :
    selectInternships(classification, "general", classification.classifications.length);
  const sentKeys = identitySet(sentInternships);
  const eligible = rankedGeneral.filter(internship => !isSent(sentKeys, internship));
  const quota = quotaSelection(eligible, metadata, config.minimumCategories, config.limit);
  const quotaSet = new Set(quota);
  const remainingPool = eligible.filter(item => !quotaSet.has(item))
    .slice(0, config.randomCandidatePoolSize);
  const randomSelections = sampleWithoutReplacement(
    remainingPool, Math.max(0, config.limit - quota.length), random
  );
  const selected = [...quota, ...randomSelections];
  const { achieved, unmet } = countMinimums(selected, metadata, config.minimumCategories);

  const entries = selected.map(internship => {
    const classificationItem = metadata.get(internship);
    const specificFields = DISPLAY_ORDER.filter(field =>
      field !== "general" && classificationItem?.fields?.includes(field)
    );
    const displayCategory = specificFields[0] || "general";
    return {
      internship,
      classification: classificationItem,
      fields: [...(classificationItem?.fields || [])],
      fieldLabels: effectiveFieldLabels(classificationItem),
      displayCategory,
      displayCategoryLabel: FIELD_LABELS[displayCategory],
    };
  });
  entries.sort((a, b) => {
    const category = DISPLAY_ORDER.indexOf(a.displayCategory) - DISPLAY_ORDER.indexOf(b.displayCategory);
    if (category !== 0) return category;
    return (getPostedTimestamp(b.internship) ?? 0) - (getPostedTimestamp(a.internship) ?? 0);
  });
  const groups = DISPLAY_ORDER.map(field => ({
    field,
    label: FIELD_LABELS[field],
    entries: entries.filter(entry => entry.displayCategory === field),
  })).filter(group => group.entries.length > 0);
  const displayedClassifications = entries.map(entry => entry.classification).filter(Boolean);

  return {
    internships: entries.map(entry => entry.internship),
    entries,
    groups,
    sourceLabel: classificationSourceLabel(displayedClassifications),
    diagnostics: {
      eligibleCount: eligible.length,
      quotaSelectionCount: quota.length,
      randomSelectionCount: randomSelections.length,
      achievedMinimums: achieved,
      unmetMinimums: unmet,
    },
  };
}

module.exports = {
  DISPLAY_ORDER,
  sampleWithoutReplacement,
  selectDigestInternships,
  validateDigestConfig,
};
