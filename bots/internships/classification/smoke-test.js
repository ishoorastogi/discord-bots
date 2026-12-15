"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createMLClient, loadMLConfig } = require("../ml-api");
const { createClassificationCoordinator } = require(".");

const fixturePath = path.join(__dirname, "..", "test-scripts", "test-data", "internship.json");
const internships = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const mlClient = createMLClient(loadMLConfig({}, process.env));
const coordinator = createClassificationCoordinator({ mlClient });

(async () => {
  try {
    const live = await coordinator.classifyInternships(internships);
    if (live.source !== "ml") {
      throw new Error(`Expected live ML classification, received ${live.source}`);
    }
    console.log("Live unified classification:");
    console.log(JSON.stringify(live, null, 2));

    mlClient.disable();
    const disabled = await coordinator.classifyInternships(internships);
    if (disabled.source !== "legacy") throw new Error("Disabled ML did not use legacy classification");
    console.log(`Disabled source: ${disabled.source}`);

    mlClient.enable();
    const restored = await coordinator.classifyInternships(internships);
    if (restored.source !== "ml") {
      throw new Error(`Expected restored ML classification, received ${restored.source}`);
    }
    console.log(`Restored source: ${restored.source}`);
  } catch (error) {
    console.error(`Phase 2 smoke test failed (${error.code || error.name}): ${error.message}`);
    process.exitCode = 1;
  } finally {
    await mlClient.shutdown();
  }
})();
