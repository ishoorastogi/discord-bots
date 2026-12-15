"use strict";

const { ERROR_CODES, error } = require("./errors");

const INTERNSHIP_FIELDS = Object.freeze([
  "id", "company", "role", "location", "locations", "applicationUrl", "datePosted",
]);
const INTERNSHIP_FIELD_SET = new Set(INTERNSHIP_FIELDS);
const STATUSES = new Set(["classified", "no_categories", "zero_feature_abstention"]);
const CATEGORIES = new Set([
  "software_engineering",
  "machine_learning_ai",
  "data_science_analytics",
  "cybersecurity",
  "electrical_engineering",
  "mechanical_engineering",
  "biomedical_engineering",
  "information_technology_systems",
  "computer_engineering",
]);
const TRANSIENT_SERVER_CODES = new Set([
  "REQUEST_TIMEOUT", "INTERNAL_SERVICE_ERROR", "SERVER_CAPACITY",
]);

function validateTag(tag) {
  if (typeof tag !== "string" || !tag.trim()) {
    throw error(ERROR_CODES.INVALID_REQUEST, "ML request tag must be a nonempty string");
  }
  return tag;
}

function validateInternships(internships, maxBatchSize) {
  if (!Array.isArray(internships)) {
    throw error(ERROR_CODES.INVALID_REQUEST, "Internship data must be an array");
  }
  if (internships.length > maxBatchSize) {
    throw error(ERROR_CODES.INVALID_REQUEST, `Internship batch exceeds the limit of ${maxBatchSize}`);
  }
  internships.forEach((record, index) => {
    const keys = record && typeof record === "object" && !Array.isArray(record)
      ? Object.keys(record) : [];
    if (keys.length !== INTERNSHIP_FIELDS.length || keys.some(key => !INTERNSHIP_FIELD_SET.has(key))) {
      throw error(ERROR_CODES.INVALID_REQUEST, `Invalid internship record at index ${index}`);
    }
    for (const name of ["id", "company", "role", "location", "applicationUrl"]) {
      if (typeof record[name] !== "string") {
        throw error(ERROR_CODES.INVALID_REQUEST, `Invalid internship ${name} at index ${index}`);
      }
    }
    if (!Array.isArray(record.locations) || record.locations.some(value => typeof value !== "string")) {
      throw error(ERROR_CODES.INVALID_REQUEST, `Invalid internship locations at index ${index}`);
    }
    if (!Number.isInteger(record.datePosted)) {
      throw error(ERROR_CODES.INVALID_REQUEST, `Invalid internship datePosted at index ${index}`);
    }
  });
}

function validateResponseEnvelope(response, expectedTag) {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw error(ERROR_CODES.INVALID_RESPONSE, "ML response must be an object");
  }
  if (typeof response.success !== "boolean" ||
      (response.tag !== expectedTag && !(response.success === false && response.tag === null))) {
    throw error(ERROR_CODES.UNEXPECTED_RESPONSE, "ML response does not match the pending request tag");
  }
  if (!response.success) {
    const serverError = response.error;
    if (!serverError || typeof serverError !== "object" ||
        typeof serverError.code !== "string" || typeof serverError.message !== "string") {
      throw error(ERROR_CODES.INVALID_RESPONSE, "ML failure response has an invalid error envelope");
    }
    throw error(ERROR_CODES.SERVER_ERROR, serverError.message, {
      transient: TRANSIENT_SERVER_CODES.has(serverError.code),
      details: { serverCode: serverError.code, recordIndex: serverError.recordIndex },
    });
  }
  if (!("data" in response)) {
    throw error(ERROR_CODES.INVALID_RESPONSE, "Successful ML response is missing data");
  }
  return response;
}

function validateInternshipResponse(response, internships) {
  const results = response.data;
  if (!Array.isArray(results) || results.length !== internships.length) {
    throw error(ERROR_CODES.INVALID_INTERNSHIP_RESPONSE, "ML internship result count does not match the request");
  }
  const requestedIds = new Map();
  for (const record of internships) requestedIds.set(record.id, (requestedIds.get(record.id) || 0) + 1);
  for (const [index, result] of results.entries()) {
    if (!result || typeof result !== "object" || Array.isArray(result) ||
        typeof result.id !== "string" || !STATUSES.has(result.status) ||
        !Array.isArray(result.categories) ||
        result.categories.some(value => typeof value !== "string" || !CATEGORIES.has(value)) ||
        new Set(result.categories).size !== result.categories.length) {
      throw error(ERROR_CODES.INVALID_INTERNSHIP_RESPONSE, `Invalid ML internship result at index ${index}`);
    }
    const remaining = requestedIds.get(result.id) || 0;
    if (!remaining) {
      throw error(ERROR_CODES.INVALID_INTERNSHIP_RESPONSE, `Unexpected ML internship result id at index ${index}`);
    }
    requestedIds.set(result.id, remaining - 1);
  }
  return results;
}

module.exports = {
  INTERNSHIP_FIELDS,
  validateTag,
  validateInternships,
  validateResponseEnvelope,
  validateInternshipResponse,
};
