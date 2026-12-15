"use strict";

const {
  createInternshipId,
  createLegacyInternshipId,
} = require("../services/internshipFilter");
const { ML_CATEGORIES, isKnownMLCategory, mapMLCategories } = require("./categoryMapping");

const VALID_STATUSES = new Set(["classified", "no_categories", "zero_feature_abstention"]);

function usableIdentity(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function resolveEntries(internships) {
  const entries = internships.map((internship, index) => ({
    internship,
    index,
    identity: usableIdentity(createInternshipId(internship)),
    sourceId: usableIdentity(internship?.id),
    legacyId: usableIdentity(createLegacyInternshipId(internship)),
    requestId: null,
    inputFallbackReason: null,
  }));

  const sourceGroups = new Map();
  for (const entry of entries) {
    if (!entry.sourceId) continue;
    const group = sourceGroups.get(entry.sourceId) || [];
    group.push(entry);
    sourceGroups.set(entry.sourceId, group);
  }

  const proposed = new Map();
  for (const entry of entries) {
    const sourceDuplicates = entry.sourceId ? sourceGroups.get(entry.sourceId).length > 1 : false;
    entry.requestId = sourceDuplicates ? entry.legacyId : (entry.sourceId || entry.legacyId);
    if (!entry.requestId) {
      entry.inputFallbackReason = "missing_input_identity";
      continue;
    }
    const group = proposed.get(entry.requestId) || [];
    group.push(entry);
    proposed.set(entry.requestId, group);
  }

  for (const group of proposed.values()) {
    if (group.length < 2) continue;
    for (const entry of group) {
      entry.requestId = null;
      entry.inputFallbackReason = "ambiguous_input_identity";
    }
  }

  for (const entry of entries) {
    if (entry.requestId) entry.identity = entry.requestId;
  }

  return entries;
}

function createRequestRecord(entry) {
  const internship = entry.internship;
  if (!internship || typeof internship !== "object" || Array.isArray(internship)) return null;
  const company = typeof internship.company === "string" ? internship.company : null;
  const role = typeof internship.role === "string" ? internship.role : null;
  const location = typeof internship.location === "string" ? internship.location : null;
  const applicationUrl = typeof internship.applicationUrl === "string" ? internship.applicationUrl : null;
  const locations = Array.isArray(internship.locations) &&
    internship.locations.every(value => typeof value === "string") ? [...internship.locations] : null;
  if ([company, role, location, applicationUrl, locations].some(value => value === null)) return null;
  return {
    id: entry.requestId,
    company,
    role,
    location,
    locations,
    applicationUrl,
    datePosted: Number.isInteger(internship.datePosted) ? internship.datePosted : 0,
  };
}

function prepareMLBatch(internships) {
  if (!Array.isArray(internships)) throw new TypeError("ML preparation requires an array");
  const entries = resolveEntries(internships);
  const requests = [];
  for (const entry of entries) {
    if (!entry.requestId) continue;
    const request = createRequestRecord(entry);
    if (!request) {
      entry.requestId = null;
      entry.inputFallbackReason = "invalid_ml_input";
      continue;
    }
    requests.push(request);
  }
  return { entries, requests };
}

function validateIndividualResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return "malformed_result";
  if (typeof result.id !== "string" || !result.id.trim()) return "malformed_result";
  if (!VALID_STATUSES.has(result.status)) return "invalid_status";
  if (!Array.isArray(result.categories)) return "invalid_categories";
  if (result.categories.some(category => !isKnownMLCategory(category))) return "unknown_category";
  if (new Set(result.categories).size !== result.categories.length) return "invalid_categories";
  if (result.status === "classified" && result.categories.length === 0) return "invalid_status_categories";
  if (result.status !== "classified" && result.categories.length !== 0) return "invalid_status_categories";
  return null;
}

function completeUnitMap(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === ML_CATEGORIES.length && ML_CATEGORIES.every(category =>
      Object.hasOwn(value, category) && typeof value[category] === "number" &&
      Number.isFinite(value[category]) && value[category] >= 0 && value[category] <= 1
    );
}

function preservedLearningMetadata(result) {
  if (typeof result.modelVersion !== "string" || !result.modelVersion.trim()) return {};
  if (result.status === "zero_feature_abstention") {
    if (result.learningMetadata?.zeroFeatureAbstention !== true) return {};
    return {
      modelVersion: result.modelVersion,
      learningMetadata: { zeroFeatureAbstention: true },
    };
  }
  if (!completeUnitMap(result.probabilities) || !completeUnitMap(result.uncertainty) ||
      typeof result.overallUncertainty !== "number" || !Number.isFinite(result.overallUncertainty) ||
      result.overallUncertainty < 0 || result.overallUncertainty > 1) return {};
  return {
    modelVersion: result.modelVersion,
    probabilities: { ...result.probabilities },
    uncertainty: { ...result.uncertainty },
    overallUncertainty: result.overallUncertainty,
  };
}

/** Interprets individual records from an envelope-validated Phase 1 response. */
function interpretMLResults(prepared, payload) {
  if (!Array.isArray(payload)) {
    const error = new TypeError("ML classification response data must be an array");
    error.code = "ML_UNREADABLE_CLASSIFICATION_PAYLOAD";
    throw error;
  }
  const byRequestId = new Map(prepared.entries
    .filter(entry => entry.requestId)
    .map(entry => [entry.requestId, entry]));
  const responseGroups = new Map();
  let unexpectedResults = 0;
  let unassociatedInvalidResults = 0;

  for (const result of payload) {
    const id = usableIdentity(result?.id);
    if (!id) {
      unassociatedInvalidResults += 1;
      continue;
    }
    if (!byRequestId.has(id)) {
      unexpectedResults += 1;
      continue;
    }
    const group = responseGroups.get(id) || [];
    group.push(result);
    responseGroups.set(id, group);
  }

  const decisions = new Map();
  const diagnostics = {
    validML: 0,
    noCategories: 0,
    zeroFeatureAbstentions: 0,
    missingResults: 0,
    duplicateResults: 0,
    unexpectedResults,
    invalidResults: unassociatedInvalidResults,
  };

  for (const entry of prepared.entries) {
    if (!entry.requestId) continue;
    const results = responseGroups.get(entry.requestId) || [];
    if (results.length === 0) {
      diagnostics.missingResults += 1;
      decisions.set(entry.index, { fallbackReason: "missing_result", ml: null });
      continue;
    }
    if (results.length > 1) {
      diagnostics.duplicateResults += 1;
      decisions.set(entry.index, { fallbackReason: "duplicate_result_id", ml: null });
      continue;
    }
    const result = results[0];
    const invalidReason = validateIndividualResult(result);
    if (invalidReason) {
      diagnostics.invalidResults += 1;
      decisions.set(entry.index, {
        fallbackReason: invalidReason,
        ml: {
          status: typeof result.status === "string" ? result.status : null,
          categories: Array.isArray(result.categories) ? [...result.categories] : null,
        },
      });
      continue;
    }
    const ml = {
      status: result.status,
      categories: [...result.categories],
      ...preservedLearningMetadata(result),
    };
    if (result.status === "zero_feature_abstention") {
      diagnostics.zeroFeatureAbstentions += 1;
      decisions.set(entry.index, { fallbackReason: "zero_feature_abstention", ml });
      continue;
    }
    const mapped = mapMLCategories(result.categories);
    diagnostics.validML += 1;
    if (result.status === "no_categories") diagnostics.noCategories += 1;
    decisions.set(entry.index, { fields: mapped.fields, ml });
  }

  return { decisions, diagnostics };
}

module.exports = {
  VALID_STATUSES,
  prepareMLBatch,
  interpretMLResults,
  validateIndividualResult,
};
