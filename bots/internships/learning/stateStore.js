"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const SCHEMA_VERSION = 2;
const LEGACY_SCHEMA_VERSION = 1;

class LearningStateCorruptionError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "LearningStateCorruptionError";
    this.code = "LEARNING_STATE_CORRUPT";
  }
}

function initialState(now = new Date().toISOString()) {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 0,
    deliverySequence: 0,
    postCounter: 0,
    cycle: { id: randomUUID(), startedAt: now, boundarySequence: 0 },
    deliveryIds: [],
    candidatePool: [],
    historicalCandidatePool: [],
    polls: {},
    feedbackQueue: {},
    deadLetters: {},
    eventCursor: "0",
    processedEventIds: [],
    notifications: {},
    lastBackendStatus: null,
    statusSyncedAt: null,
    lastError: null,
  };
}

function validateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state) || state.schemaVersion !== SCHEMA_VERSION) {
    throw new LearningStateCorruptionError(`Unsupported learning state schema; expected version ${SCHEMA_VERSION}`);
  }
  for (const key of ["revision", "deliverySequence", "postCounter"]) {
    if (!Number.isInteger(state[key]) || state[key] < 0) throw new LearningStateCorruptionError(`Invalid learning state ${key}`);
  }
  if (!state.cycle || typeof state.cycle.id !== "string" || !Number.isInteger(state.cycle.boundarySequence)) {
    throw new LearningStateCorruptionError("Invalid learning state cycle");
  }
  for (const key of ["deliveryIds", "candidatePool", "historicalCandidatePool", "processedEventIds"]) {
    if (!Array.isArray(state[key])) throw new LearningStateCorruptionError(`Invalid learning state ${key}`);
  }
  for (const key of ["polls", "feedbackQueue", "deadLetters", "notifications"]) {
    if (!state[key] || typeof state[key] !== "object" || Array.isArray(state[key])) {
      throw new LearningStateCorruptionError(`Invalid learning state ${key}`);
    }
  }
  if (typeof state.eventCursor !== "string" || !/^\d+$/.test(state.eventCursor)) {
    throw new LearningStateCorruptionError("Invalid learning event cursor");
  }
  return state;
}

function clone(value) {
  return structuredClone(value);
}

function migrateState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (value.schemaVersion !== LEGACY_SCHEMA_VERSION) return value;
  const migrated = clone(value);
  migrated.schemaVersion = SCHEMA_VERSION;
  migrated.historicalCandidatePool = Array.isArray(migrated.candidatePool)
    ? clone(migrated.candidatePool)
    : [];
  return migrated;
}

function createLearningStateStore({ filePath, fsModule = fs, clock = () => new Date() } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) throw new TypeError("Learning state file path is required");
  const backupPath = `${filePath}.bak`;
  const temporaryPath = `${filePath}.tmp`;
  let state = null;
  let initialized = false;
  let queue = Promise.resolve();

  async function parseFile(target) {
    const contents = await fsModule.readFile(target, "utf8");
    let parsed;
    try { parsed = JSON.parse(contents); }
    catch (cause) { throw new LearningStateCorruptionError(`Learning state JSON is corrupt at ${target}`, { cause }); }
    const migrated = migrateState(parsed);
    return { state: validateState(migrated), original: parsed, migrated: migrated !== parsed };
  }

  async function syncWrite(target, contents) {
    const handle = await fsModule.open(target, "w", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      if (typeof handle.sync === "function") await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async function persist(next, previous = null) {
    await fsModule.mkdir(path.dirname(filePath), { recursive: true });
    if (previous) {
      const backupTemporary = `${backupPath}.tmp`;
      await syncWrite(backupTemporary, `${JSON.stringify(previous, null, 2)}\n`);
      await fsModule.rename(backupTemporary, backupPath);
    }
    await syncWrite(temporaryPath, `${JSON.stringify(next, null, 2)}\n`);
    await fsModule.rename(temporaryPath, filePath);
    try {
      const directory = await fsModule.open(path.dirname(filePath), "r");
      try { if (typeof directory.sync === "function") await directory.sync(); }
      finally { await directory.close(); }
    } catch (cause) {
      if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(cause.code)) throw cause;
    }
  }

  async function initialize() {
    if (initialized) return clone(state);
    try {
      const loaded = await parseFile(filePath);
      state = loaded.state;
      if (loaded.migrated) await persist(state, loaded.original);
    } catch (cause) {
      if (cause.code === "ENOENT") {
        try {
          state = (await parseFile(temporaryPath)).state;
          await persist(state);
        } catch (temporaryCause) {
          if (temporaryCause.code !== "ENOENT") throw temporaryCause;
          try {
            state = (await parseFile(backupPath)).state;
            await persist(state);
          } catch (backupCause) {
            if (backupCause.code !== "ENOENT") throw backupCause;
            state = initialState(clock().toISOString());
            await persist(state);
          }
        }
      } else {
        try {
          state = (await parseFile(backupPath)).state;
          await persist(state);
        } catch (backupCause) {
          throw new LearningStateCorruptionError(
            "Learning state and backup are unreadable; refusing to reset continuous-learning state",
            { cause: backupCause }
          );
        }
      }
    }
    initialized = true;
    return clone(state);
  }

  async function read() {
    await initialize();
    await queue;
    return clone(state);
  }

  function update(mutator) {
    if (typeof mutator !== "function") return Promise.reject(new TypeError("State update requires a mutator"));
    const operation = queue.then(async () => {
      await initialize();
      const previous = state;
      const next = clone(state);
      const result = await mutator(next);
      next.schemaVersion = SCHEMA_VERSION;
      next.revision = previous.revision + 1;
      validateState(next);
      await persist(next, previous);
      state = next;
      return result === undefined ? clone(next) : result;
    });
    queue = operation.catch(() => {});
    return operation;
  }

  return { initialize, read, update, filePath, backupPath };
}

module.exports = {
  LearningStateCorruptionError, SCHEMA_VERSION, createLearningStateStore, initialState, migrateState, validateState,
};
