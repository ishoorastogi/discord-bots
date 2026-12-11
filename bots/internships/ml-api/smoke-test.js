"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createMLClient, loadMLConfig } = require(".");

const fixturePath = path.join(__dirname, "..", "test-scripts", "test-data", "internship.json");
const internships = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const client = createMLClient(loadMLConfig({}, process.env));

(async () => {
  try {
    const classifications = await client.classifyInternships(internships);
    console.log(`ML production client classified ${classifications.length} internship(s).`);
    console.log(JSON.stringify(classifications, null, 2));
  } catch (error) {
    console.error(`ML production client smoke test failed (${error.code || error.name}): ${error.message}`);
    process.exitCode = 1;
  } finally {
    await client.shutdown();
  }
})();
