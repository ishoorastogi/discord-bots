"use strict";

const sharedLogger = require("../../../shared/utils/logger");

function createGracefulShutdown({ mlClient, backend, discordClient, learningSubsystem,
  cancelPendingMLNotification = () => {}, processObject = process,
  logger = { error: sharedLogger.logError } } = {}) {
  let shutdownPromise = null;
  let registered = false;
  const listeners = new Map();

  function shutdown(exitCode = 0) {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      cancelPendingMLNotification();
      const results = await Promise.allSettled([
        Promise.resolve().then(() => learningSubsystem?.stop?.()),
        Promise.resolve().then(() => mlClient?.shutdown?.()),
        Promise.resolve().then(() => backend?.disconnect?.()),
        Promise.resolve().then(() => discordClient?.destroy?.()),
      ]);
      for (const result of results) {
        if (result.status === "rejected") logger.error("Graceful shutdown step failed", result.reason);
      }
      processObject.exit(exitCode);
    })();
    return shutdownPromise;
  }

  function register() {
    if (registered) return;
    registered = true;
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const listener = () => { void shutdown(0); };
      listeners.set(signal, listener);
      processObject.once(signal, listener);
    }
  }

  function unregister() {
    for (const [signal, listener] of listeners) processObject.removeListener(signal, listener);
    listeners.clear();
    registered = false;
  }

  return { register, shutdown, unregister };
}

module.exports = { createGracefulShutdown };
