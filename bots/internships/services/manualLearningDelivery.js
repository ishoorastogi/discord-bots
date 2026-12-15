"use strict";

const { logWarn } = require("../../../shared/utils/logger");

function classificationEntriesForInternships(detailed, internships) {
  if (!detailed || !Array.isArray(internships) || !internships.length) return [];
  const delivered = new Set(internships);
  const classifications = detailed.classifications || detailed.classification?.classifications || [];
  return classifications
    .filter(entry => delivered.has(entry.internship))
    .map(classification => ({ internship: classification.internship, classification }));
}

async function registerManualLearningDelivery({ learning, message, internships, detailed } = {}) {
  if (!learning || typeof learning.recordManualDelivery !== "function") return 0;
  const entries = classificationEntriesForInternships(detailed, internships);
  if (!entries.length) return 0;
  try {
    await learning.recordManualDelivery({
      message,
      channelId: message?.channelId,
      entries,
    });
    return entries.length;
  } catch (cause) {
    logWarn(`[Learning] Could not persist successful manual delivery: ${cause?.code || cause?.message || "unknown error"}`);
    return 0;
  }
}

module.exports = { classificationEntriesForInternships, registerManualLearningDelivery };
