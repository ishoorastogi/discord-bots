"use strict";

const { loadConfig } = require("../../config");

function display(value) {
  if (value === null || value === undefined) return "Unavailable";
  if (typeof value === "object") return JSON.stringify(value).slice(0, 500);
  return String(value);
}

function formatStatus(status) {
  const backend = status.backend;
  return [
    "**Continuous Learning Status**",
    `Continuous Learning: ${backend ? (backend.enabled ? "Enabled" : "Disabled") : "Unavailable"}`,
    `Active Model: ${display(backend?.activeModelVersion)}`,
    `Backend status updated: ${status.statusSyncedAt || "Never"}`,
    "**Polling**",
    `Active Polls: ${status.activePolls}`,
    `Posted Internships: ${status.postCounter}/${status.threshold}`,
    `Current-Cycle Candidates: ${status.currentCandidatePoolSize ?? status.candidatePoolSize}`,
    `Historical Candidates Available for Manual Polling: ${status.historicalCandidatePoolSize ?? 0}`,
    "Candidate counts are frontend availability only; the backend makes the final eligibility decision.",
    `Pending Confirmations: ${status.pendingConfirmations}`,
    `Pending Feedback: ${status.pendingFeedback}`,
    `Dead Letters: ${status.deadLetters}`,
    `Pending Notifications: ${status.pendingNotifications}`,
    "**Feedback and Training**",
    `Accepted Training Feedback: ${display(backend?.acceptedTrainingFeedbackCount)}`,
    `Accepted Evaluation Feedback: ${display(backend?.acceptedEvaluationFeedbackCount)}`,
    `Rejected Feedback: ${display(backend?.rejectedFeedbackCount)}`,
    `Pending Review Feedback: ${display(backend?.pendingReviewFeedbackCount)}`,
    `New Training Examples: ${display(backend?.newTrainingEligibleExamples)}/${display(backend?.retrainingThreshold)}`,
    `Remaining: ${display(backend?.remainingBeforeRetraining)}`,
    `Training State: ${display(backend?.currentTrainingState)}`,
    `Latest Training Result: ${display(backend?.lastTrainingResult)}`,
    `Latest Promotion Result: ${display(backend?.lastPromotionResult)}`,
    status.lastError ? `Last frontend error: ${status.lastError.code}` : null,
  ].filter(Boolean).join("\n").slice(0, 2000);
}

async function expectedPollResponse(error, learning) {
  const code = error?.serverCode || error?.code;
  if (code === "NO_FRONTEND_CANDIDATES") {
    let status;
    try { status = await learning.getStatus(); } catch {}
    const details = error.details || {};
    const postCounter = status?.postCounter ?? details.postCounter ?? 0;
    const threshold = status?.threshold ?? details.threshold ?? "?";
    const historical = status?.historicalCandidatePoolSize ?? details.historicalCandidates ?? 0;
    const active = status?.activePolls ?? details.activePolls ?? 0;
    return [
      "No eligible current-cycle or historical internship candidates are available for a manual poll.",
      `Automatic collection progress: ${postCounter}/${threshold}`,
      `Historical candidates available: ${historical}`,
      `Active polls: ${active}`,
      "Frontend availability does not guarantee backend eligibility.",
    ].join("\n");
  }
  if (code === "LEARNING_DISABLED") {
    return "Continuous learning is disabled by the backend. Enable it before creating a poll.";
  }
  if (code === "NO_ELIGIBLE_CANDIDATE") {
    return "The backend rejected all available candidates under its eligibility, duplicate, cooldown, or uncertainty policies. No poll was created.";
  }
  if (code === "POLL_CREATION_IN_PROGRESS") {
    return "Another learning poll creation operation is already in progress. Try again after it finishes.";
  }
  const unavailableCodes = new Set([
    "LEARNING_REQUEST_FAILED", "ML_CONNECTION_FAILED", "ML_REQUEST_TIMEOUT",
    "ML_CONNECTION_LOST", "ML_SERVICE_UNAVAILABLE", "ML_RECOVERY_EXHAUSTED",
    "ML_CLIENT_DISABLED", "ML_CLIENT_SHUT_DOWN", "REQUEST_TIMEOUT",
  ]);
  if (error?.transient === true || unavailableCodes.has(code)) {
    return "The ML backend is temporarily unavailable. No candidate was consumed; try again later.";
  }
  return null;
}

function usage(client) {
  const mention = client?.user?.id ? `<@${client.user.id}>` : "@Internship Job Bot";
  return [
    "**Continuous Learning Management**",
    `\`${mention} /learn status\``,
    `\`${mention} /learn enable|disable\``,
    `\`${mention} /learn poll\``,
    `\`${mention} /learn train\``,
    `\`${mention} /learn models\``,
    `\`${mention} /learn promote|rollback <modelVersion>\``,
    `\`${mention} /learn review <feedbackId> approve|reject|invalidate [reason]\``,
    `\`${mention} /learn review <feedbackId> correct <complete-labels-json> [reason]\``,
  ].join("\n");
}

module.exports = {
  name: "/learn",
  expectedPollResponse,
  formatStatus,
  async execute(message, client, backend, args, controls) {
    const config = loadConfig();
    if (message.author.id !== config.botOwnerId) {
      await message.reply("You are not authorized to manage continuous learning.");
      return;
    }
    const learning = controls?.learning;
    if (!learning) throw new Error("Continuous-learning controls are unavailable");
    const action = args[0]?.toLowerCase();
    if (!action) return message.reply(usage(client));
    if (action === "status") return message.reply(formatStatus(await learning.getStatus({ refresh: true })));
    if (action === "enable" || action === "disable") {
      const result = await learning.setEnabled(action === "enable");
      await message.reply(`Continuous learning ${result.enabled ? "enabled" : "disabled"} by the backend${result.changed ? "." : " (no change)."}`);
      return;
    }
    if (action === "poll") {
      try {
        const poll = await learning.createManualPoll();
        await message.reply(`Learning poll created: ${poll.messageId}`);
      } catch (error) {
        const response = await expectedPollResponse(error, learning);
        if (response) await message.reply(response);
        else throw error;
      }
      return;
    }
    if (action === "train") {
      const job = await learning.train();
      await message.reply(`Training queued. Job: ${job.jobId}; snapshot: ${job.snapshotId}.`);
      return;
    }
    if (action === "models") {
      const models = await learning.getModels();
      const lines = [
        "**Continuous Learning Models**",
        `Active: ${models.activeModel || "None"}`,
        `Previous: ${models.previousModels.join(", ") || "None"}`,
        ...models.models.map(model =>
          `- ${model.modelVersion || model.version || "Unknown"}: ${model.state || "unknown"}`
        ),
      ];
      await message.reply(lines.join("\n").slice(0, 2000));
      return;
    }
    if (action === "promote" || action === "rollback") {
      const version = args[1];
      if (!version) return message.reply(`Usage: /learn ${action} <modelVersion>`);
      const result = await learning[action](version);
      await message.reply(`${action === "promote" ? "Promotion" : "Rollback"} confirmed. Active model: ${result.activeModelVersion}.`);
      return;
    }
    if (action === "review") {
      const feedbackId = args[1];
      const reviewAction = args[2]?.toLowerCase();
      if (!feedbackId || !["approve", "reject", "correct", "invalidate"].includes(reviewAction)) {
        return message.reply("Usage: /learn review <feedbackId> approve|reject|invalidate [reason], or correct <complete-labels-json> [reason]");
      }
      let labels;
      let reason;
      if (reviewAction === "correct") {
        try { labels = JSON.parse(args[3]); }
        catch { return message.reply("Correction requires a valid complete nine-category labels JSON object."); }
        reason = args.slice(4).join(" ") || undefined;
      } else {
        reason = args.slice(3).join(" ") || undefined;
      }
      const result = await learning.review({ feedbackId, action: reviewAction, labels, reason });
      await message.reply(`Feedback ${result.feedbackId} is now ${result.state}${result.partition ? ` (${result.partition})` : ""}.`);
      return;
    }
    await message.reply(usage(client));
  },
};
