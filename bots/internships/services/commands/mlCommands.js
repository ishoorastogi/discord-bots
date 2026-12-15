"use strict";

const { loadConfig } = require("../../config");

let notificationGeneration = 0;

function cancelPendingMLNotification() {
  notificationGeneration += 1;
}

function mention(client) {
  return client?.user?.id ? `<@${client.user.id}>` : "@Internship Job Bot";
}

function formatStatus(status, learningStatus = null) {
  const exhausted = status.state === "recovery_exhausted";
  return [
    "**ML Classification Status**",
    `Enabled: ${status.enabled ? "Yes" : "No"}`,
    `Connected: ${status.connected ? "Yes" : "No"}`,
    `Recovery active: ${status.recovering ? "Yes" : "No"}`,
    `Recovery stage: ${status.recoveryStage || "None"}`,
    `Recovery attempt: ${status.recoveryAttempt || 0}`,
    `Recovery exhausted: ${exhausted ? "Yes" : "No"}`,
    `Keyword fallback expected: ${!status.enabled || !status.connected ? "Yes" : "No"}`,
    `Last error code: ${status.lastErrorCode || "None"}`,
    `Active model: ${learningStatus?.backend?.activeModelVersion || "Unavailable"}`,
  ].join("\n");
}

module.exports = {
  name: "/ml",
  cancelPendingMLNotification,
  formatStatus,

  async execute(message, client, backend, args, controls) {
    const config = loadConfig();
    if (message.author.id !== config.botOwnerId) {
      await message.reply("You are not authorized to manage ML classification.");
      return;
    }
    if (!controls || typeof controls.getMLStatus !== "function") {
      throw new Error("ML controls are unavailable");
    }
    const action = args[0]?.toLowerCase();
    if (action === "status") {
      let learningStatus = null;
      try { learningStatus = await controls.getLearningStatus?.(); } catch {}
      await message.reply(formatStatus(controls.getMLStatus(), learningStatus));
      return;
    }
    if (action === "disable") {
      cancelPendingMLNotification();
      await controls.disableML();
      await message.reply("ML classification disabled. Internship retrieval will use keyword-based classification.");
      return;
    }
    if (action === "enable") {
      const current = controls.getMLStatus();
      if (current.enabled && current.connected) {
        await message.reply("ML classification is already enabled and connected.");
        return;
      }
      await controls.enableML();
      await message.reply("ML classification enabled. Attempting to connect to the ML service.");
      const generation = ++notificationGeneration;
      Promise.resolve(controls.connectML({ restartRecovery: true })).then(async outcome => {
        if (generation !== notificationGeneration || outcome?.status === "cancelled") return;
        if (outcome?.status === "connected") {
          await message.reply(
            "ML service transport connection established. Machine learning classification is enabled."
          );
        } else if (outcome?.status === "exhausted") {
          await message.reply(
            "Unable to connect to the ML service after all recovery attempts.\n" +
            "ML remains enabled, and internship retrieval will use keyword-based fallback until the service becomes available."
          );
        }
      }).catch(() => {});
      return;
    }
    await message.reply(
      "Usage:\n" +
      `\`${mention(client)} /ml enable\`\n` +
      `\`${mention(client)} /ml disable\`\n` +
      `\`${mention(client)} /ml status\``
    );
  },
};
