"use strict";

const path = require("node:path");

const DEFAULTS = Object.freeze({
  postsPerPoll: 10,
  pollDurationHours: 24,
  candidateMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  historicalCandidateAgeDays: 30,
  reconciliationIntervalMs: 5 * 60 * 1000,
  feedbackIntervalMs: 60 * 1000,
  statusIntervalMs: 5 * 60 * 1000,
  eventIntervalMs: 2 * 60 * 1000,
  recoveryIntervalMs: 2 * 60 * 1000,
  statusStaleMs: 2 * 60 * 1000,
  voterPageSize: 100,
  eventPageSize: 100,
  retryBaseMs: 30 * 1000,
  retryMaxMs: 30 * 60 * 1000,
  maximumSimultaneousPolls: null,
  feedbackRetriesEnabled: true,
  eventRetrievalEnabled: true,
});

const SETTING_KEYS = new Set([
  ...Object.keys(DEFAULTS), "pollChannelId", "adminChannelId", "statePath",
]);

function positiveInteger(value, name, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

function envInteger(env, name, fallback, minimum, maximum) {
  if (env[name] === undefined || env[name] === "") return fallback;
  const value = Number(env[name]);
  return positiveInteger(value, name, minimum, maximum);
}

function optionalString(value, name) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string`);
  return value.trim();
}

function loadLearningConfig(settings = {}, env = process.env, overrides = {}) {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  for (const key of Object.keys(source)) {
    if (!SETTING_KEYS.has(key)) throw new Error(`Unsupported learning configuration setting: ${key}`);
  }
  const config = {
    ...DEFAULTS,
    ...source,
    pollChannelId: optionalString(env.LEARNING_POLL_CHANNEL_ID || source.pollChannelId || overrides.defaultChannelId, "learning.pollChannelId"),
    adminChannelId: optionalString(env.LEARNING_ADMIN_CHANNEL_ID || source.adminChannelId, "learning.adminChannelId"),
    managementToken: optionalString(env.ML_LEARNING_MANAGEMENT_TOKEN, "ML_LEARNING_MANAGEMENT_TOKEN"),
    statePath: optionalString(env.LEARNING_STATE_PATH || source.statePath, "learning.statePath") ||
      path.join(__dirname, "../data/learningState.json"),
  };
  config.postsPerPoll = envInteger(env, "LEARNING_POSTS_PER_POLL", config.postsPerPoll, 1, 10000);
  config.pollDurationHours = envInteger(env, "LEARNING_POLL_DURATION_HOURS", config.pollDurationHours, 1, 768);
  config.candidateMaxAgeMs = envInteger(env, "LEARNING_CANDIDATE_MAX_AGE_MS", config.candidateMaxAgeMs, 60000);
  config.historicalCandidateAgeDays = positiveInteger(
    envInteger(
      env, "LEARNING_HISTORICAL_CANDIDATE_AGE_DAYS", config.historicalCandidateAgeDays, 1, 3650
    ),
    "learning.historicalCandidateAgeDays", 1, 3650
  );
  for (const key of ["reconciliationIntervalMs", "feedbackIntervalMs", "statusIntervalMs",
    "eventIntervalMs", "recoveryIntervalMs", "statusStaleMs", "retryBaseMs", "retryMaxMs"]) {
    config[key] = positiveInteger(config[key], `learning.${key}`, 1000);
  }
  config.voterPageSize = positiveInteger(config.voterPageSize, "learning.voterPageSize", 1, 100);
  config.eventPageSize = positiveInteger(config.eventPageSize, "learning.eventPageSize", 1, 500);
  if (config.maximumSimultaneousPolls !== null) {
    throw new Error("learning.maximumSimultaneousPolls must be null (unlimited)");
  }
  for (const key of ["feedbackRetriesEnabled", "eventRetrievalEnabled"]) {
    if (typeof config[key] !== "boolean") throw new Error(`learning.${key} must be boolean`);
  }
  if (config.retryMaxMs < config.retryBaseMs) throw new Error("learning.retryMaxMs must be >= retryBaseMs");
  return Object.freeze(config);
}

module.exports = { DEFAULTS, loadLearningConfig };
