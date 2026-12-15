"use strict";

const contracts = require("./contracts");

class LearningAPIError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "LearningAPIError";
    this.code = code;
    this.transient = options.transient === true;
    if (options.serverCode) this.serverCode = options.serverCode;
  }
}

function validateSimpleManagement(value, name) {
  contracts.exactKeys(value, ["enabled", "changed"], [], name);
  contracts.boolean(value.enabled, `${name}.enabled`);
  contracts.boolean(value.changed, `${name}.changed`);
  return value;
}

function createLearningAPI({ mlClient, managementToken = null } = {}) {
  if (!mlClient || typeof mlClient.request !== "function") {
    throw new TypeError("Learning API requires the existing ML client request interface");
  }

  async function call(tag, data, validate) {
    let response;
    try {
      response = await mlClient.request(tag, data);
    } catch (cause) {
      const serverCode = cause?.details?.serverCode;
      throw new LearningAPIError(serverCode || cause?.code || "LEARNING_REQUEST_FAILED",
        cause?.message || "Learning request failed", {
          cause, serverCode, transient: cause?.transient === true,
        });
    }
    if (!response || response.tag !== tag || response.success !== true || !("data" in response)) {
      throw new LearningAPIError("INVALID_LEARNING_RESPONSE", `Malformed successful response for ${tag}`);
    }
    try {
      return validate ? validate(response.data) : response.data;
    } catch (cause) {
      throw new LearningAPIError("INVALID_LEARNING_RESPONSE", `Invalid ${tag} response: ${cause.message}`, { cause });
    }
  }

  function authorization() {
    if (!managementToken) {
      throw new LearningAPIError("MANAGEMENT_TOKEN_MISSING",
        "Continuous-learning management authorization is not configured");
    }
    return managementToken;
  }

  function selectCandidate(candidates) {
    if (!Array.isArray(candidates)) throw new TypeError("candidates must be an array");
    candidates.forEach((value, index) => contracts.candidate(value, `candidates[${index}]`));
    return call("learning_candidate", { candidates }, contracts.reservation);
  }

  function confirmCandidate(reservationId, pollId) {
    contracts.string(reservationId, "reservationId");
    contracts.string(pollId, "pollId");
    return call("learning_candidate_confirm", { reservationId, pollId }, contracts.reservation);
  }

  function cancelCandidate(reservationId) {
    contracts.string(reservationId, "reservationId");
    return call("learning_candidate_cancel", { reservationId }, contracts.reservation);
  }

  function feedback(payload) {
    contracts.feedbackPayload(payload);
    return call("learning_feedback", payload, contracts.feedbackResponse);
  }

  function getStatus() {
    return call("learning_status", {}, contracts.status);
  }

  function setEnabled(enabled) {
    if (typeof enabled !== "boolean") throw new TypeError("enabled must be boolean");
    const tag = enabled ? "learning_enable" : "learning_disable";
    return call(tag, { authorization: authorization() }, value => validateSimpleManagement(value, tag));
  }

  function train() {
    return call("learning_train", { authorization: authorization() }, value => {
      contracts.exactKeys(value, ["jobId", "snapshotId", "state"], [], "training response");
      contracts.string(value.jobId, "training response.jobId");
      contracts.string(value.snapshotId, "training response.snapshotId");
      if (value.state !== "queued") throw new TypeError("training response.state must be queued");
      return value;
    });
  }

  function models() {
    return call("learning_models", {}, value => {
      contracts.exactKeys(value, ["activeModel", "previousModels", "models"], [], "models response");
      if (value.activeModel !== null) contracts.string(value.activeModel, "models response.activeModel");
      if (!Array.isArray(value.previousModels) || !Array.isArray(value.models)) throw new TypeError("models response arrays are invalid");
      value.previousModels.forEach((item, index) => contracts.string(item, `previousModels[${index}]`));
      value.models.forEach((item, index) => contracts.object(item, `models[${index}]`));
      return value;
    });
  }

  function activate(tag, modelVersion) {
    contracts.string(modelVersion, "modelVersion");
    return call(tag, { authorization: authorization(), modelVersion }, value => {
      contracts.object(value, `${tag} response`);
      contracts.string(value.activeModelVersion, `${tag} response.activeModelVersion`);
      if (value.previousModelVersion !== null) contracts.string(value.previousModelVersion, `${tag} response.previousModelVersion`);
      return value;
    });
  }

  function review({ feedbackId, action, labels, reason }) {
    contracts.string(feedbackId, "feedbackId");
    if (!["approve", "reject", "correct", "invalidate"].includes(action)) throw new TypeError("Invalid feedback review action");
    const data = { authorization: authorization(), feedbackId, action };
    if (labels !== undefined) data.labels = contracts.nullableLabelMap(labels, "labels");
    if (reason !== undefined) data.reason = contracts.string(reason, "reason");
    return call("learning_feedback_review", data, value => {
      contracts.exactKeys(value, ["feedbackId", "state", "partition"], [], "review response");
      contracts.string(value.feedbackId, "review response.feedbackId");
      contracts.string(value.state, "review response.state");
      return value;
    });
  }

  function events(after, limit) {
    const data = {};
    if (after !== undefined && after !== null) {
      if (typeof after !== "string" || !/^\d+$/.test(after)) throw new TypeError("after must be a numeric string");
      data.after = after;
    }
    if (limit !== undefined) data.limit = contracts.integer(limit, "limit", 1);
    if (data.limit > 500) throw new RangeError("limit must not exceed 500");
    return call("learning_events", data, contracts.events);
  }

  return {
    cancelCandidate, confirmCandidate, events, feedback, getStatus, models,
    promote: version => activate("learning_promote", version),
    review, rollback: version => activate("learning_rollback", version),
    selectCandidate, setEnabled, train,
  };
}

module.exports = { LearningAPIError, createLearningAPI };
