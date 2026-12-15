const cron = require("node-cron");
const { Events } = require("discord.js");
const BackendClient = require("./api/backendClient");
const { createMLClient } = require("./ml-api");
const { createClassificationCoordinator } = require("./classification");
const {
  createInternshipRetrievalService,
  configureInternshipRetrievalService,
} = require("./services/getCurrentInternships");
const { getMLEnabled, setMLEnabled } = require("./services/mlState");
const { createGracefulShutdown } = require("./services/lifecycle");
const { cancelPendingMLNotification } = require("./services/commands/mlCommands");
const { createLearningSubsystem } = require("./learning");

const {
  getBackendEnabled,
  setBackendEnabled,
} = require("./services/backendState");

const {
  isMuted,
} = require("./services/botState");

const {
  handleMentionCommand,
} = require("./services/commands/handleMentionCommand");

const {
  createClient,
} = require("../../shared/discord/createClient");

const {
  logInfo,
  logError,
} = require("../../shared/utils/logger");

const {
  loadConfig,
} = require("./config");

const {
  runInternshipDigest,
} = require("./services/runInternshipDigest");

const config = loadConfig();
const client = createClient();

const backend = new BackendClient(
  config.backend.host,
  config.backend.port,
  getBackendEnabled()
);
let mlClient;
let retrievalService;
let lifecycle;
let learningSubsystem = null;
let classificationEnabled;

async function runDigest() {
  try {
    if (await isMuted()) {
      logInfo(
        "Internship digest skipped because the bot is muted."
      );
      return;
    }

    const internships = await runInternshipDigest({
      client,
      channelId: config.internshipChannelId,
      retrievalService,
      digestConfig: config.digest,
      ...(learningSubsystem ? {
        onDelivered: delivery => learningSubsystem.recordDigestDelivery(delivery),
      } : {}),
    });

    logInfo(
      `Sent ${internships.length} internships to Discord.`
    );
  } catch (error) {
    logError(
      "Failed to run internship digest",
      error
    );
  }
}

client.once(Events.ClientReady, async (readyClient) => {
  logInfo(
    `Logged in as ${readyClient.user.tag}`
  );

  if (learningSubsystem) {
    void learningSubsystem.start().catch(error => {
      logError("Continuous learning frontend failed to initialize; ordinary bot operation will continue", error);
    });
  }

  cron.schedule(
    config.cronSchedule,
    runDigest,
    {
      timezone: config.timezone,
    }
  );

  logInfo(
    `Internship digest scheduled: ${config.cronSchedule} (${config.timezone})`
  );

  if (config.runOnStartup) {
    logInfo("RUN_ON_STARTUP enabled. Running internship digest.");

    await runDigest();
  }
});

client.on("error", (error) => {
  logError("Discord client error", error);
});

client.on(Events.MessageCreate, async (message) => {
  // Ignore commands outside this instance's configured channel
  if (message.channelId !== config.internshipChannelId) {
    return;
  }

  await handleMentionCommand(
    message,
    client,
    backend,
    {
      enableBackend,
      disableBackend,
      getBackendStatus,
      enableML,
      disableML,
      getMLStatus,
      connectML,
      learning: learningSubsystem,
      getLearningStatus: options => learningSubsystem?.getStatus(options),
      shutdown,
    }
  );
});

backend.connect();

function enableBackend() {
  setBackendEnabled(true);
  backend.enable();

  return backend.getStatus();
}

function disableBackend() {
  setBackendEnabled(false);
  backend.disconnect();

  return backend.getStatus();
}

function getBackendStatus() {
  return backend.getStatus();
}

async function enableML() {
  await setMLEnabled(true);
  classificationEnabled = true;
  mlClient.enable();
  return getMLStatus();
}

async function disableML() {
  await setMLEnabled(false);
  classificationEnabled = false;
  return getMLStatus();
}

function getMLStatus() {
  const status = mlClient.getStatus();
  if (!config.learning) return status;
  return { ...status, enabled: classificationEnabled, transportEnabled: status.enabled };
}

function connectML(options) {
  return mlClient.connectOrRecover(options);
}

function shutdown(exitCode = 0) {
  return lifecycle.shutdown(exitCode);
}

async function start() {
  const persistedEnabled = getMLEnabled(config.ml.enabled);
  classificationEnabled = persistedEnabled;
  mlClient = createMLClient({ ...config.ml, enabled: persistedEnabled });
  const coordinator = createClassificationCoordinator({
    mlClient,
    isClassificationEnabled: () => classificationEnabled,
  });
  retrievalService = createInternshipRetrievalService({ coordinator });
  configureInternshipRetrievalService(retrievalService);
  if (config.learning) {
    // Keep the shared transport available for learning even when classification
    // is logically disabled and all retrieval uses the legacy classifier.
    if (!mlClient.isEnabled()) mlClient.enable();
    learningSubsystem = createLearningSubsystem({
      mlClient,
      discordClient: client,
      config: config.learning,
      isMuted,
    });
  }
  lifecycle = createGracefulShutdown({
    mlClient,
    backend,
    discordClient: client,
    learningSubsystem,
    cancelPendingMLNotification,
  });
  lifecycle.register();
  await client.login(config.discordToken);
}

start().catch(error => {
  logError("Failed to start Internship Bot", error);
});
