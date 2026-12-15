"use strict";

const { CATEGORIES, FEEDBACK_STATES, SELECTION_METHODS } = require("./constants");

function object(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

function string(value, name, nullable = false) {
  if (nullable && value === null) return value;
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} must be a nonempty string`);
  return value;
}

function integer(value, name, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) throw new TypeError(`${name} must be an integer >= ${minimum}`);
  return value;
}

function boolean(value, name) {
  if (typeof value !== "boolean") throw new TypeError(`${name} must be boolean`);
  return value;
}

function iso(value, name) {
  string(value, name);
  if (!Number.isFinite(Date.parse(value)) || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw new TypeError(`${name} must be a timezone-aware ISO timestamp`);
  }
  return value;
}

function exactKeys(value, required, optional = [], name = "value") {
  object(value, name);
  const keys = new Set(Object.keys(value));
  for (const key of required) if (!keys.has(key)) throw new TypeError(`${name} is missing ${key}`);
  const allowed = new Set([...required, ...optional]);
  for (const key of keys) if (!allowed.has(key)) throw new TypeError(`${name} contains unsupported field ${key}`);
  return value;
}

function categoryList(value, name) {
  if (!Array.isArray(value) || value.some(item => !CATEGORIES.includes(item)) ||
      new Set(value).size !== value.length) throw new TypeError(`${name} is invalid`);
  return value;
}

function numberMap(value, name) {
  object(value, name);
  if (Object.keys(value).length !== CATEGORIES.length || CATEGORIES.some(key =>
    !Object.hasOwn(value, key) || typeof value[key] !== "number" ||
    !Number.isFinite(value[key]) || value[key] < 0 || value[key] > 1)) {
    throw new TypeError(`${name} must contain all canonical categories with finite values in [0,1]`);
  }
  return value;
}

function nullableLabelMap(value, name) {
  object(value, name);
  if (Object.keys(value).length !== CATEGORIES.length || CATEGORIES.some(key =>
    !Object.hasOwn(value, key) || ![0, 1, null].includes(value[key]))) {
    throw new TypeError(`${name} must contain all canonical categories with 0, 1, or null values`);
  }
  return value;
}

function candidate(value, name = "candidate", allowBackendFields = false) {
  exactKeys(value,
    ["id", "company", "role", "applicationUrl", "status", "categories", "modelVersion"],
    ["location", "locations", "datePosted", "probabilities", "uncertainty", "overallUncertainty",
      ...(allowBackendFields ? ["normalizedTitle", "titleGroup", "candidateId", "zeroFeatureAbstention"] : [])], name);
  for (const key of ["id", "company", "role", "applicationUrl", "status", "modelVersion"]) string(value[key], `${name}.${key}`);
  categoryList(value.categories, `${name}.categories`);
  if (!["classified", "no_categories", "zero_feature_abstention"].includes(value.status)) {
    throw new TypeError(`${name}.status is invalid`);
  }
  if (value.status !== "zero_feature_abstention") {
    numberMap(value.probabilities, `${name}.probabilities`);
    numberMap(value.uncertainty, `${name}.uncertainty`);
    if (typeof value.overallUncertainty !== "number" || !Number.isFinite(value.overallUncertainty) ||
        value.overallUncertainty < 0 || value.overallUncertainty > 1) {
      throw new TypeError(`${name}.overallUncertainty is invalid`);
    }
  }
  if (value.locations !== undefined && (!Array.isArray(value.locations) || value.locations.some(item => typeof item !== "string"))) {
    throw new TypeError(`${name}.locations is invalid`);
  }
  if (value.datePosted !== undefined && !Number.isInteger(value.datePosted)) throw new TypeError(`${name}.datePosted is invalid`);
  return value;
}

function reservation(value) {
  exactKeys(value, [
    "reservationId", "status", "pollId", "candidateId", "internshipId", "title",
    "normalizedTitle", "titleGroup", "modelVersion", "selectionMethod", "candidate",
    "createdAt", "updatedAt", "expiresAt",
  ], [], "reservation");
  for (const key of ["reservationId", "status", "candidateId", "internshipId", "title", "normalizedTitle",
    "titleGroup", "modelVersion", "selectionMethod"]) string(value[key], `reservation.${key}`);
  if (!["pending", "confirmed", "completed", "cancelled", "expired"].includes(value.status)) {
    throw new TypeError("reservation.status is invalid");
  }
  if (value.status === "pending" && value.pollId !== null) throw new TypeError("pending reservation pollId must be null");
  if (value.pollId !== null) string(value.pollId, "reservation.pollId");
  if (!SELECTION_METHODS.has(value.selectionMethod)) throw new TypeError("reservation.selectionMethod is invalid");
  candidate(value.candidate, "reservation.candidate", true);
  for (const key of ["createdAt", "updatedAt", "expiresAt"]) iso(value[key], `reservation.${key}`);
  return value;
}

function feedbackPayload(value) {
  exactKeys(value, [
    "submissionId", "pollId", "reservationId", "internshipId", "company", "title",
    "applicationUrl", "modelVersion", "originalClassifications", "selectionMethod",
    "pollOpenedAt", "pollClosedAt", "validVoters", "categoryVotes", "noneOfAboveVotes",
    "invalidBallots",
  ], ["location", "originalProbabilities", "originalUncertainty"], "feedback");
  for (const key of ["submissionId", "pollId", "reservationId", "internshipId", "company", "title",
    "applicationUrl", "modelVersion", "selectionMethod"]) string(value[key], `feedback.${key}`);
  categoryList(value.originalClassifications, "feedback.originalClassifications");
  if (!SELECTION_METHODS.has(value.selectionMethod)) throw new TypeError("feedback.selectionMethod is invalid");
  iso(value.pollOpenedAt, "feedback.pollOpenedAt");
  iso(value.pollClosedAt, "feedback.pollClosedAt");
  if (Date.parse(value.pollClosedAt) <= Date.parse(value.pollOpenedAt)) throw new TypeError("pollClosedAt must follow pollOpenedAt");
  for (const key of ["validVoters", "noneOfAboveVotes", "invalidBallots"]) integer(value[key], `feedback.${key}`);
  object(value.categoryVotes, "feedback.categoryVotes");
  if (Object.keys(value.categoryVotes).length !== CATEGORIES.length || CATEGORIES.some(key =>
    !Object.hasOwn(value.categoryVotes, key) || !Number.isInteger(value.categoryVotes[key]) ||
    value.categoryVotes[key] < 0 || value.categoryVotes[key] > value.validVoters)) {
    throw new TypeError("feedback.categoryVotes is invalid");
  }
  if (value.noneOfAboveVotes > value.validVoters) throw new TypeError("noneOfAboveVotes exceeds validVoters");
  if (value.originalProbabilities !== undefined) numberMap(value.originalProbabilities, "feedback.originalProbabilities");
  if (value.originalUncertainty !== undefined) numberMap(value.originalUncertainty, "feedback.originalUncertainty");
  return value;
}

function feedbackResponse(value) {
  exactKeys(value, ["feedbackId", "state", "partition", "resolvedLabels", "labels", "reasons", "idempotent"], [], "feedback response");
  string(value.feedbackId, "feedback response.feedbackId");
  if (!FEEDBACK_STATES.has(value.state)) throw new TypeError("feedback response.state is invalid");
  if (value.partition !== null && !["training", "evaluation"].includes(value.partition)) throw new TypeError("feedback response.partition is invalid");
  integer(value.resolvedLabels, "feedback response.resolvedLabels");
  nullableLabelMap(value.labels, "feedback response.labels");
  if (!Array.isArray(value.reasons) || value.reasons.some(item => typeof item !== "string")) throw new TypeError("feedback response.reasons is invalid");
  boolean(value.idempotent, "feedback response.idempotent");
  return value;
}

function status(value) {
  object(value, "learning status");
  const required = [
    "enabled", "activeModelVersion", "previousModelVersions", "acceptedFeedbackCount",
    "acceptedTrainingFeedbackCount", "acceptedEvaluationFeedbackCount", "rejectedFeedbackCount",
    "pendingReviewFeedbackCount", "activeCandidateReservationCount", "newTrainingEligibleExamples",
    "retrainingThreshold", "remainingBeforeRetraining", "automaticTrainingCooldown",
    "pendingAutomaticTraining", "currentTrainingJob", "currentTrainingState", "lastTrainingResult",
    "latestCandidateModel", "latestEvaluationResult", "promotionEligibility", "lastPromotionResult",
    "lastRollbackResult",
  ];
  for (const key of required) if (!Object.hasOwn(value, key)) throw new TypeError(`learning status is missing ${key}`);
  boolean(value.enabled, "learning status.enabled");
  for (const key of ["acceptedFeedbackCount", "acceptedTrainingFeedbackCount", "acceptedEvaluationFeedbackCount",
    "rejectedFeedbackCount", "pendingReviewFeedbackCount", "activeCandidateReservationCount",
    "newTrainingEligibleExamples", "retrainingThreshold", "remainingBeforeRetraining"]) integer(value[key], `learning status.${key}`);
  if (!Array.isArray(value.previousModelVersions) || value.previousModelVersions.some(item => typeof item !== "string")) {
    throw new TypeError("learning status.previousModelVersions is invalid");
  }
  return value;
}

function events(value) {
  exactKeys(value, ["events", "nextCursor"], [], "events response");
  string(value.nextCursor, "events response.nextCursor");
  if (!/^\d+$/.test(value.nextCursor) || !Array.isArray(value.events)) throw new TypeError("events response is invalid");
  for (const event of value.events) {
    exactKeys(event, ["id", "type", "createdAt", "data"], [], "learning event");
    if (!/^\d+$/.test(string(event.id, "learning event.id"))) throw new TypeError("learning event.id is invalid");
    string(event.type, "learning event.type");
    iso(event.createdAt, "learning event.createdAt");
    object(event.data, "learning event.data");
  }
  return value;
}

module.exports = {
  boolean, candidate, categoryList, events, exactKeys, feedbackPayload, feedbackResponse,
  integer, iso, nullableLabelMap, numberMap, object, reservation, status, string,
};
