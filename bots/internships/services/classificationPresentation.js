"use strict";

const FIELD_LABELS = Object.freeze({
  cs: "Computer Science", ee: "Electrical Engineering", me: "Mechanical Engineering",
  ce: "Computer Engineering", bm: "Biomedical Engineering", general: "Other Engineering",
});
const SHORT_FIELD_LABELS = Object.freeze({
  cs: "CS", ee: "EE", me: "ME", ce: "CE", bm: "BM", general: "General",
});

function classificationSourceLabel(classifications) {
  if (!Array.isArray(classifications) || classifications.length === 0) return null;
  const sources = new Set(classifications.map(item => item?.source).filter(Boolean));
  if (sources.size === 1 && sources.has("ml")) return "Classification: Machine Learning";
  if (sources.size === 1 && sources.has("legacy")) return "Classification: Keyword-Based";
  return "Classification: Machine Learning + Keyword-Based";
}

function classificationsForInternships(internships, classificationResult) {
  const byInternship = new Map(
    (classificationResult?.classifications || []).map(item => [item.internship, item])
  );
  return (internships || []).map(internship => byInternship.get(internship)).filter(Boolean);
}

function effectiveFieldLabels(classification) {
  return (classification?.fields || []).filter(field => field !== "general")
    .map(field => SHORT_FIELD_LABELS[field] || field.toUpperCase());
}

module.exports = {
  FIELD_LABELS, SHORT_FIELD_LABELS, classificationSourceLabel,
  classificationsForInternships, effectiveFieldLabels,
};
