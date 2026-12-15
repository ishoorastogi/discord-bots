"use strict";

const { createClassificationCoordinator } = require("./coordinator");
const { selectInternships } = require("./selection");
const {
  CATEGORY_FIELDS,
  ML_CATEGORIES,
  RETRIEVAL_FIELDS,
  isKnownMLCategory,
  mapMLCategories,
} = require("./categoryMapping");
const { classifyLegacyInternship, classifyLegacyBatch } = require("./legacyAdapter");

module.exports = {
  createClassificationCoordinator,
  selectInternships,
  CATEGORY_FIELDS,
  ML_CATEGORIES,
  RETRIEVAL_FIELDS,
  isKnownMLCategory,
  mapMLCategories,
  classifyLegacyInternship,
  classifyLegacyBatch,
};
