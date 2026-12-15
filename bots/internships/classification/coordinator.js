"use strict";

const sharedLogger = require("../../../shared/utils/logger");
const { classifyLegacyInternship } = require("./legacyAdapter");
const { prepareMLBatch, interpretMLResults } = require("./mlAdapter");

function defaultLogger() {
  return { info: sharedLogger.logInfo, warn: sharedLogger.logWarn };
}

function legacyClassification(entry, reason, scope, ml = null) {
  return {
    internship: entry.internship,
    identity: entry.identity,
    fields: classifyLegacyInternship(entry.internship).fields,
    source: "legacy",
    ml,
    fallback: { occurred: true, scope, reason },
  };
}

function mlClassification(entry, decision) {
  return {
    internship: entry.internship,
    identity: entry.identity,
    fields: [...decision.fields],
    source: "ml",
    ml: {
      ...decision.ml,
      categories: [...decision.ml.categories],
      ...(decision.ml.probabilities ? { probabilities: { ...decision.ml.probabilities } } : {}),
      ...(decision.ml.uncertainty ? { uncertainty: { ...decision.ml.uncertainty } } : {}),
      ...(decision.ml.learningMetadata ? { learningMetadata: { ...decision.ml.learningMetadata } } : {}),
    },
    fallback: { occurred: false, scope: null, reason: null },
  };
}

function batchSource(classifications) {
  if (classifications.length === 0) return "none";
  const sources = new Set(classifications.map(item => item.source));
  return sources.size === 1 ? classifications[0].source : "mixed";
}

function fallbackReason(cause) {
  if (typeof cause?.code === "string" && cause.code) return cause.code;
  return "ml_request_failed";
}

function createDiagnostics(inputCount, submittedToML, started, now) {
  return {
    inputCount,
    submittedToML,
    validML: 0,
    noCategories: 0,
    zeroFeatureAbstentions: 0,
    individualLegacyFallbacks: 0,
    fullBatchLegacyFallbacks: 0,
    missingResults: 0,
    duplicateResults: 0,
    unexpectedResults: 0,
    invalidResults: 0,
    invalidInputIdentities: 0,
    fullBatchFallbackReason: null,
    durationMs: Math.max(0, now() - started),
  };
}

function createClassificationCoordinator({ mlClient, isClassificationEnabled,
  logger = defaultLogger(), now = Date.now } = {}) {
  if (!mlClient || typeof mlClient.request !== "function" || typeof mlClient.isEnabled !== "function") {
    throw new TypeError("Classification coordinator requires an ML client with request() and isEnabled()");
  }
  if (!logger || typeof logger.info !== "function" || typeof logger.warn !== "function") {
    throw new TypeError("Classification coordinator requires info and warn logger methods");
  }
  const classificationEnabled = isClassificationEnabled || (() => mlClient.isEnabled());
  if (typeof classificationEnabled !== "function") {
    throw new TypeError("Classification enablement must be a function");
  }

  function logSummary(result) {
    const d = result.diagnostics;
    if (d.unexpectedResults || d.invalidResults || d.missingResults ||
        d.duplicateResults || d.invalidInputIdentities) {
      logger.warn(
        `[ML] Classification anomalies missing=${d.missingResults} duplicate=${d.duplicateResults} ` +
        `unexpected=${d.unexpectedResults} invalid=${d.invalidResults} ` +
        `invalid_input_identity=${d.invalidInputIdentities}`
      );
    }
    logger.info(
      `[ML] Classification source=${result.source} input=${d.inputCount} submitted=${d.submittedToML} ` +
      `valid_ml=${d.validML} no_categories=${d.noCategories} abstentions=${d.zeroFeatureAbstentions} ` +
      `individual_fallback=${d.individualLegacyFallbacks} full_batch_fallback=${d.fullBatchLegacyFallbacks} ` +
      `reason=${d.fullBatchFallbackReason || "none"} duration_ms=${d.durationMs}`
    );
  }

  function fullLegacy(prepared, reason, started, submittedToML) {
    const classifications = prepared.entries.map(entry =>
      legacyClassification(entry, reason, "batch")
    );
    const diagnostics = createDiagnostics(classifications.length, submittedToML, started, now);
    diagnostics.fullBatchLegacyFallbacks = classifications.length;
    diagnostics.fullBatchFallbackReason = reason;
    diagnostics.invalidInputIdentities = prepared.entries.filter(entry => !entry.requestId).length;
    const result = { source: "legacy", classifications, diagnostics };
    logSummary(result);
    return result;
  }

  async function classifyInternships(internships) {
    if (!Array.isArray(internships)) {
      throw new TypeError("Classification coordinator requires an array of internships");
    }
    const started = now();
    if (internships.length === 0) {
      const result = {
        source: "none",
        classifications: [],
        diagnostics: createDiagnostics(0, 0, started, now),
      };
      logSummary(result);
      return result;
    }

    const prepared = prepareMLBatch(internships);
    if (!classificationEnabled()) return fullLegacy(prepared, "ml_disabled", started, 0);

    const maxBatchSize = mlClient.config?.maxBatchSize;
    if (Number.isInteger(maxBatchSize) && internships.length > maxBatchSize) {
      return fullLegacy(prepared, "ml_batch_too_large", started, 0);
    }

    if (prepared.requests.length === 0) {
      const classifications = prepared.entries.map(entry =>
        legacyClassification(entry, entry.inputFallbackReason, "individual")
      );
      const diagnostics = createDiagnostics(internships.length, 0, started, now);
      diagnostics.individualLegacyFallbacks = classifications.length;
      diagnostics.invalidInputIdentities = classifications.length;
      const result = { source: "legacy", classifications, diagnostics };
      logSummary(result);
      return result;
    }

    let response;
    try {
      response = await mlClient.request("internship", prepared.requests);
      if (!response || response.tag !== "internship" || response.success !== true || !("data" in response)) {
        const invalid = new TypeError("ML client returned an invalid successful envelope");
        invalid.code = "ML_INVALID_RESPONSE";
        throw invalid;
      }
    } catch (cause) {
      return fullLegacy(prepared, fallbackReason(cause), started, prepared.requests.length);
    }

    let interpreted;
    try {
      interpreted = interpretMLResults(prepared, response.data);
    } catch (cause) {
      return fullLegacy(prepared, fallbackReason(cause), started, prepared.requests.length);
    }

    const classifications = prepared.entries.map(entry => {
      if (!entry.requestId) {
        return legacyClassification(entry, entry.inputFallbackReason, "individual");
      }
      const decision = interpreted.decisions.get(entry.index);
      if (!decision || decision.fallbackReason) {
        return legacyClassification(
          entry,
          decision?.fallbackReason || "missing_result",
          "individual",
          decision?.ml || null
        );
      }
      return mlClassification(entry, decision);
    });

    const individualLegacyFallbacks = classifications.filter(item => item.source === "legacy").length;
    const diagnostics = {
      ...createDiagnostics(internships.length, prepared.requests.length, started, now),
      ...interpreted.diagnostics,
      individualLegacyFallbacks,
      durationMs: Math.max(0, now() - started),
    };
    diagnostics.invalidInputIdentities = prepared.entries.filter(entry => !entry.requestId).length;
    const result = { source: batchSource(classifications), classifications, diagnostics };
    logSummary(result);
    return result;
  }

  return { classifyInternships };
}

module.exports = { createClassificationCoordinator };
