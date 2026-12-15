"use strict";

const fs = require("node:fs");
const path = require("node:path");
const sharedLogger = require("../../../shared/utils/logger");

const DEFAULT_PATH = path.join(__dirname, "../data/mlState.json");

function createMLStateStore({ filePath = DEFAULT_PATH, fsModule = fs,
  logger = { warn: sharedLogger.logWarn } } = {}) {
  function getEnabled(configuredDefault) {
    try {
      const parsed = JSON.parse(fsModule.readFileSync(filePath, "utf8"));
      if (typeof parsed?.enabled === "boolean") return parsed.enabled;
      logger.warn("[ML] Ignoring invalid persisted runtime state; using configured default");
    } catch (cause) {
      if (cause.code !== "ENOENT") {
        logger.warn("[ML] Unable to read persisted runtime state; using configured default");
      }
    }
    return configuredDefault;
  }

  function setEnabled(enabled) {
    if (typeof enabled !== "boolean") throw new TypeError("ML enabled state must be boolean");
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    fsModule.mkdirSync(path.dirname(filePath), { recursive: true });
    try {
      fsModule.writeFileSync(temporaryPath, `${JSON.stringify({ enabled }, null, 2)}\n`, "utf8");
      fsModule.renameSync(temporaryPath, filePath);
    } catch (cause) {
      try { fsModule.unlinkSync(temporaryPath); } catch {}
      throw cause;
    }
    return enabled;
  }
  return { getEnabled, setEnabled };
}

const defaultStore = createMLStateStore();
module.exports = {
  createMLStateStore,
  getMLEnabled: defaultStore.getEnabled,
  setMLEnabled: defaultStore.setEnabled,
};
