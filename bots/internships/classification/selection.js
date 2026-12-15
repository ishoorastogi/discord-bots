"use strict";

const { getTopMatchingInternships } = require("../services/internshipFilter");
const { RETRIEVAL_FIELDS } = require("./categoryMapping");

function selectInternships(classificationResult, field, limit = 5) {
  if (!classificationResult || !Array.isArray(classificationResult.classifications)) {
    throw new TypeError("Selection requires a classification result");
  }
  if (!RETRIEVAL_FIELDS.includes(field)) {
    throw new RangeError(`Unknown retrieval field: ${field}`);
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("Selection requires a positive integer limit");
  }
  const matches = classificationResult.classifications
    .filter(item => Array.isArray(item.fields) && item.fields.includes(field))
    .map(item => item.internship);
  if (matches.length === 0) return [];
  return getTopMatchingInternships({
    internships: matches,
    limit,
    predicate: () => true,
    name: "selectInternships",
  });
}

module.exports = { selectInternships };
