"use strict";

const readline = require("node:readline/promises");
const settings = require("../config.json");
const { loadDigestConfig } = require("../config");
const { createMLClient, loadMLConfig } = require("../ml-api");
const { createClassificationCoordinator } = require("../classification");
const { prepareMLBatch } = require("../classification/mlAdapter");
const { createInternshipRetrievalService } = require("../services/getCurrentInternships");
const { readInternshipRepo } = require("../repos/readInternshipRepo");
const { parseInternships } = require("../services/internshipParser");
const { selectDigestInternships } = require("../services/digestSelection");

async function main() {
  const mlClient = createMLClient(loadMLConfig(settings.ml));
  const coordinator = createClassificationCoordinator({ mlClient });
  let repositoryRecordCount = 0;
  let parsed = [];
  const retrieval = createInternshipRetrievalService({
    coordinator,
    readRepository: async () => {
      const repository = await readInternshipRepo();
      repositoryRecordCount = JSON.parse(repository.content).length;
      return repository;
    },
    parse: content => {
      parsed = parseInternships(content);
      return parsed;
    },
  });
  const started = performance.now();
  try {
    const operation = await retrieval.classifyCurrentInternships();
    const classification = operation.classification;
    const prepared = prepareMLBatch(parsed);
    const serializedRequestBytes = Buffer.byteLength(JSON.stringify({
      tag: "internship", data: prepared.requests,
    }), "utf8") + 4;

    const fields = {};
    for (const field of ["general", "cs", "ce", "ee", "me", "bm"]) {
      fields[field] = retrieval.selectDetailed(classification, field).internships.length;
    }
    const digest = selectDigestInternships({
      classification,
      sentInternships: [],
      config: loadDigestConfig(settings.digest),
    });
    const diagnostics = classification.diagnostics;
    const report = {
      repositoryRecords: repositoryRecordCount,
      parsedActiveVisibleInternships: parsed.length,
      submittedToML: diagnostics.submittedToML,
      serializedMLRequestBytes: serializedRequestBytes,
      classificationDurationMs: diagnostics.durationMs,
      endToEndDurationMs: Number((performance.now() - started).toFixed(2)),
      classificationSource: classification.source,
      actualMLObserved: diagnostics.fullBatchLegacyFallbacks === 0 && diagnostics.submittedToML > 0,
      validMLClassifications: diagnostics.validML,
      noCategoryResults: diagnostics.noCategories,
      individualLegacyFallbacks: diagnostics.individualLegacyFallbacks,
      fullBatchLegacyFallbacks: diagnostics.fullBatchLegacyFallbacks,
      fullBatchFallbackReason: diagnostics.fullBatchFallbackReason,
      legacyFallbackDurationMs: diagnostics.fullBatchLegacyFallbacks > 0
        ? diagnostics.durationMs : "not observed",
      fieldMembershipCounts: fields,
      finalEligibleGeneralInternships: fields.general,
      selectedDigestCount: digest.internships.length,
      achievedDigestMinimums: digest.diagnostics.achievedMinimums,
      unmetDigestMinimums: digest.diagnostics.unmetMinimums,
      displayedClassificationSource: digest.sourceLabel,
    };
    console.log(JSON.stringify(report, null, 2));

    if (process.argv.includes("--outage")) {
      const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
      await prompt.question("Stop the ML service now, then press Enter to verify fallback. ");
      const fallback = await coordinator.classifyInternships(parsed);
      console.log(`Outage classification source: ${fallback.source}`);
      await prompt.question("Restart the same ML service now, then press Enter to verify restoration. ");
      const connection = await mlClient.connectOrRecover({ restartRecovery: true });
      console.log(`Restoration transport outcome: ${connection.status}`);
      const restored = await coordinator.classifyInternships(parsed);
      console.log(`Restored classification source: ${restored.source}`);
      prompt.close();
    }
  } finally {
    await mlClient.shutdown();
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
