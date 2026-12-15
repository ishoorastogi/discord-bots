"use strict";

const sharedLogger = require("../../../shared/utils/logger");
const { createLearningAPI } = require("./api");
const { createLearningCoordinator } = require("./coordinator");
const { createPollService } = require("./pollService");
const { createLearningStateStore } = require("./stateStore");
const { createVoteCollector } = require("./voteCollector");

function createLearningSubsystem({ mlClient, discordClient, config, isMuted, dependencies = {} } = {}) {
  const logger = dependencies.logger || {
    info: sharedLogger.logInfo,
    warn: sharedLogger.logWarn,
    error: sharedLogger.logError,
  };
  const store = dependencies.store || createLearningStateStore({ filePath: config.statePath });
  const api = dependencies.api || createLearningAPI({
    mlClient,
    managementToken: config.managementToken,
  });
  const pollService = dependencies.pollService || createPollService({
    client: discordClient,
    channelId: config.pollChannelId,
    durationHours: config.pollDurationHours,
  });
  const voteCollector = dependencies.voteCollector || createVoteCollector({
    client: discordClient,
    pageSize: config.voterPageSize,
  });
  return createLearningCoordinator({
    api, store, pollService, voteCollector, config, isMuted, logger,
    ...(dependencies.clock ? { clock: dependencies.clock } : {}),
    ...(dependencies.timers ? { timers: dependencies.timers } : {}),
  });
}

module.exports = { createLearningSubsystem };
