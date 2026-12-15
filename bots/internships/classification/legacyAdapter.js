"use strict";

const {
  isEngineeringInternship,
  isCSInternship,
  isCEInternship,
  isEEInternship,
  isMEInternship,
  isBMInternship,
} = require("../services/internshipFilter");

function classifyLegacyInternship(internship) {
  const general = isEngineeringInternship(internship);
  const fields = [];
  if (general) fields.push("general");
  if (isCSInternship(internship)) fields.push("cs");
  if (isCEInternship(internship)) fields.push("ce");
  if (general && isEEInternship(internship)) fields.push("ee");
  if (isMEInternship(internship)) fields.push("me");
  if (general && isBMInternship(internship)) fields.push("bm");
  return { fields };
}

function classifyLegacyBatch(internships) {
  if (!Array.isArray(internships)) {
    throw new TypeError("Legacy classification requires an array of internships");
  }
  return internships.map(classifyLegacyInternship);
}

module.exports = { classifyLegacyInternship, classifyLegacyBatch };
