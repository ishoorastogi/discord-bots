"use strict";

const { randomUUID } = require("node:crypto");
const { buildFeedback } = require("./feedbackBuilder");
const { candidate: validateCandidate } = require("./contracts");

const PERMANENT_FEEDBACK_ERRORS = new Set([
  "INVALID_FEEDBACK", "INVALID_TIMESTAMP", "INVALID_VOTE_COUNT", "INVALID_RESERVATION",
  "RESERVATION_MISMATCH", "CONFLICTING_SUBMISSION", "DUPLICATE_POLL",
]);
const MAX_HISTORICAL_CANDIDATES = 10_000;
const MAX_CANDIDATE_REQUEST_BYTES = 15 * 1024 * 1024;
const ACTIVE_POLL_STATES = new Set(["active", "awaiting_final_results", "posted_unconfirmed"]);

function errorCode(cause) {
  return cause?.serverCode || cause?.code || "UNKNOWN_ERROR";
}

function safeError(cause) {
  const code = errorCode(cause);
  return { code, message: String(cause?.message || code).slice(0, 500), at: new Date().toISOString() };
}

function operationalError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details, expected: true });
}

function storedCandidate(entry) {
  try { return validateCandidate(entry?.candidate); }
  catch { return null; }
}

function candidateId(entry) {
  return storedCandidate(entry)?.id || null;
}

function polledCandidateIds(state) {
  const ids = new Set();
  for (const poll of Object.values(state.polls || {})) {
    if (!poll?.messageId) continue;
    const id = poll.reservation?.candidate?.id || poll.reservation?.internshipId;
    if (typeof id === "string" && id) ids.add(id);
  }
  return ids;
}

function availableCurrentEntries(state, config, now) {
  const cutoff = now.getTime() - config.candidateMaxAgeMs;
  const polled = polledCandidateIds(state);
  return (state.candidatePool || []).filter(entry => {
    const id = candidateId(entry);
    return id && !polled.has(id) && Number.isFinite(Date.parse(entry.postedAt)) &&
      Date.parse(entry.postedAt) >= cutoff;
  });
}

function availableHistoricalEntries(state, config, now) {
  const ageDays = config.historicalCandidateAgeDays ?? 30;
  const cutoff = now.getTime() - ageDays * 24 * 60 * 60 * 1000;
  const polled = polledCandidateIds(state);
  const unique = new Map();
  for (const entry of state.historicalCandidatePool || []) {
    const id = candidateId(entry);
    const postedAt = Date.parse(entry?.postedAt);
    if (!id || polled.has(id) || !Number.isFinite(postedAt) || postedAt < cutoff) continue;
    const previous = unique.get(id);
    if (!previous) {
      unique.set(id, entry);
      continue;
    }
    if ((entry.sequence || 0) > (previous.sequence || 0)) {
      unique.set(id, {
        ...entry,
        postedAt: Date.parse(previous.postedAt) <= postedAt ? previous.postedAt : entry.postedAt,
      });
    }
  }
  return [...unique.values()]
    .sort((left, right) => (left.sequence || 0) - (right.sequence || 0))
    .slice(-MAX_HISTORICAL_CANDIDATES);
}

function pruneHistoricalCandidates(state, config, now) {
  state.historicalCandidatePool = availableHistoricalEntries(state, config, now);
}

function activePollCount(state) {
  return Object.values(state.polls || {}).filter(item => ACTIVE_POLL_STATES.has(item.state)).length;
}

function boundedCandidateEntries(entries) {
  const selected = [];
  let bytes = Buffer.byteLength('{"tag":"learning_candidate","data":{"candidates":[]}}', "utf8");
  for (const entry of entries) {
    if (selected.length >= MAX_HISTORICAL_CANDIDATES) break;
    const encoded = JSON.stringify(entry.candidate);
    const additional = Buffer.byteLength(encoded, "utf8") + (selected.length ? 1 : 0);
    if (bytes + additional > MAX_CANDIDATE_REQUEST_BYTES) continue;
    bytes += additional;
    selected.push(entry);
  }
  return selected;
}

function eligibleCandidate(entry) {
  const internship = entry?.internship;
  const ml = entry?.classification?.ml;
  const identity = entry?.classification?.identity || internship?.id;
  if (!internship || !ml || typeof identity !== "string" || !identity.trim() ||
      typeof ml.modelVersion !== "string" || !ml.modelVersion.trim()) return null;
  const value = {
    id: identity,
    company: internship.company,
    role: internship.role,
    applicationUrl: internship.applicationUrl,
    status: ml.status,
    categories: Array.isArray(ml.categories) ? [...ml.categories] : ml.categories,
    modelVersion: ml.modelVersion,
  };
  if (typeof internship.location === "string" && internship.location) value.location = internship.location;
  if (Array.isArray(internship.locations)) value.locations = [...internship.locations];
  if (Number.isInteger(internship.datePosted)) value.datePosted = internship.datePosted;
  if (ml.status !== "zero_feature_abstention") {
    value.probabilities = ml.probabilities && { ...ml.probabilities };
    value.uncertainty = ml.uncertainty && { ...ml.uncertainty };
    value.overallUncertainty = ml.overallUncertainty;
  } else if (ml.learningMetadata?.zeroFeatureAbstention !== true) {
    return null;
  }
  try { return validateCandidate(value); }
  catch { return null; }
}

function closureText(result) {
  const first = {
    accepted_training: "Poll complete: feedback accepted for model training.",
    accepted_evaluation: "Poll complete: feedback retained for model evaluation.",
    pending_review: "Poll complete: additional review is required before this feedback can be used.",
    rejected: "Poll complete: this feedback did not meet the learning requirements.",
  }[result.state] || "Poll complete: feedback was recorded.";
  return `${first}\nThank you to everyone who participated.`;
}

function eventText(event) {
  const names = {
    training_started: "Continuous-learning training started",
    training_completed: "Continuous-learning training completed",
    training_failed: "Continuous-learning training failed",
    candidate_evaluation_completed: "Candidate model evaluation completed",
    candidate_promoted: "Candidate model promoted",
    activation_failed: "Model activation failed",
    rollback_completed: "Model rollback completed",
    learning_enabled: "Continuous learning enabled",
    learning_disabled: "Continuous learning disabled",
  };
  const title = names[event.type] || `Continuous-learning event: ${event.type}`;
  const details = [];
  for (const [key, value] of Object.entries(event.data || {})) {
    if (value === null || value === undefined || typeof value === "object" || /authorization|token|path/i.test(key)) continue;
    details.push(`${key}: ${value}`);
  }
  return [`**${title}**`, `Event ${event.id} · ${event.createdAt}`, ...details.slice(0, 20)].join("\n").slice(0, 2000);
}

function createLearningCoordinator({ api, store, pollService, voteCollector, config,
  isMuted = async () => false, clock = () => new Date(), timers = { setInterval, clearInterval },
  logger = { info() {}, warn() {}, error() {} } } = {}) {
  for (const [name, value] of Object.entries({ api, store, pollService, voteCollector, config })) {
    if (!value) throw new TypeError(`Learning coordinator requires ${name}`);
  }
  let scheduleLock = null;
  let scheduleLockKind = null;
  let stopped = true;
  const intervals = [];

  async function setLastError(cause) {
    try { await store.update(state => { state.lastError = safeError(cause); }); }
    catch {}
  }

  async function syncStatus() {
    const status = await api.getStatus();
    await store.update(state => {
      state.lastBackendStatus = status;
      state.statusSyncedAt = clock().toISOString();
    });
    return status;
  }

  async function authoritativeStatus() {
    const state = await store.read();
    const age = state.statusSyncedAt ? clock().getTime() - Date.parse(state.statusSyncedAt) : Infinity;
    if (age <= config.statusStaleMs && state.lastBackendStatus) return state.lastBackendStatus;
    return syncStatus();
  }

  async function recordDelivery({ message, entries, channelId, contributesToAutomaticPolling }) {
    const messageId = message?.id && String(message.id);
    if (!messageId || !Array.isArray(entries)) {
      throw new TypeError("Learning delivery tracking requires a sent message and classification entries");
    }
    const postedAt = (message.createdAt instanceof Date ? message.createdAt : clock()).toISOString();
    await store.update(state => {
      const known = new Set(state.deliveryIds);
      for (const entry of entries) {
        const identity = entry?.classification?.identity || entry?.internship?.id || entry?.internship?.applicationUrl;
        if (!identity) continue;
        const deliveryId = `${channelId || message.channelId}:${messageId}:${identity}`;
        if (known.has(deliveryId)) continue;
        known.add(deliveryId);
        state.deliveryIds.push(deliveryId);
        if (contributesToAutomaticPolling) {
          state.deliverySequence += 1;
          state.postCounter += 1;
        }
        const candidate = eligibleCandidate(entry);
        if (candidate) {
          const stored = {
            deliveryId, sequence: state.deliverySequence, postedAt, cycleId: state.cycle.id,
            messageId, channelId: String(channelId || message.channelId), candidate,
          };
          if (contributesToAutomaticPolling) state.candidatePool.push(stored);
          state.historicalCandidatePool.push(stored);
        }
      }
      if (state.deliveryIds.length > 50000) state.deliveryIds.splice(0, state.deliveryIds.length - 50000);
      if (contributesToAutomaticPolling) {
        const cutoff = clock().getTime() - config.candidateMaxAgeMs;
        state.candidatePool = state.candidatePool.filter(item => Date.parse(item.postedAt) >= cutoff);
      }
      pruneHistoricalCandidates(state, config, clock());
    });
    if (!contributesToAutomaticPolling) return;
    void maybeSchedule().catch(async cause => {
      logger.warn(`[Learning] Automatic poll opportunity deferred: ${errorCode(cause)}`);
      await setLastError(cause);
    });
  }

  function recordDigestDelivery(delivery) {
    return recordDelivery({ ...delivery, contributesToAutomaticPolling: true });
  }

  function recordManualDelivery(delivery) {
    return recordDelivery({ ...delivery, contributesToAutomaticPolling: false });
  }

  async function attachPostedPoll(localId, posted, snapshotSequence) {
    await store.update(state => {
      const poll = state.polls[localId];
      if (!poll) throw new Error("Poll operation disappeared during posting");
      Object.assign(poll, {
        messageId: posted.messageId, channelId: posted.channelId, guildId: posted.guildId,
        answerMapping: posted.answerMapping, openedAt: posted.openedAt, expiresAt: posted.expiresAt,
        state: "posted_unconfirmed", confirmationState: "pending", updatedAt: clock().toISOString(),
      });
      if (!poll.cycleAdvanced) {
        const selectedId = poll.reservation?.candidate?.id || poll.reservation?.internshipId;
        state.historicalCandidatePool = state.historicalCandidatePool.filter(
          item => item.candidate?.id !== selectedId
        );
        if (poll.advancesCycle !== false) {
          state.candidatePool = state.candidatePool.filter(item => item.sequence > snapshotSequence);
          state.postCounter = Math.max(0, state.deliverySequence - snapshotSequence);
          state.cycle = {
            id: randomUUID(), startedAt: clock().toISOString(), boundarySequence: snapshotSequence,
          };
        } else {
          state.candidatePool = state.candidatePool.filter(item => item.candidate?.id !== selectedId);
        }
        poll.cycleAdvanced = true;
      }
    });
  }

  async function confirm(localId) {
    const state = await store.read();
    const poll = state.polls[localId];
    if (!poll?.messageId || poll.confirmationState === "confirmed") return;
    let reservation;
    try {
      reservation = await api.confirmCandidate(poll.reservation.reservationId, poll.messageId);
    } catch (cause) {
      if (["RESERVATION_NOT_FOUND", "RESERVATION_NOT_ACTIVE"].includes(errorCode(cause))) {
        await store.update(next => {
          const current = next.polls[localId];
          current.state = "requires_review";
          current.lastError = safeError(cause);
          current.updatedAt = clock().toISOString();
          const id = `confirmation-review:${localId}`;
          next.notifications[id] = {
            id, kind: "event", channelId: config.adminChannelId,
            content: `Learning poll ${current.messageId} requires review because its backend reservation can no longer be confirmed.`,
            attempts: 0, nextAttemptAt: clock().toISOString(), createdAt: clock().toISOString(),
          };
        });
      }
      throw cause;
    }
    await store.update(next => {
      const current = next.polls[localId];
      current.reservation = reservation;
      current.confirmationState = "confirmed";
      current.state = "active";
      current.retry = null;
      current.updatedAt = clock().toISOString();
    });
  }

  async function createPoll({ manual = false } = {}) {
    const status = await authoritativeStatus();
    if (!status.enabled) {
      const error = new Error("Continuous learning is disabled by the backend");
      error.code = "LEARNING_DISABLED";
      throw error;
    }
    if (!manual && await isMuted()) {
      const error = new Error("The bot is muted");
      error.code = "BOT_MUTED";
      throw error;
    }
    if (manual) {
      await store.update(state => { pruneHistoricalCandidates(state, config, clock()); });
    }
    const snapshot = await store.read();
    if (!manual && snapshot.postCounter < config.postsPerPoll) return null;
    const currentEntries = availableCurrentEntries(snapshot, config, clock());
    const currentIds = new Set(currentEntries.map(candidateId));
    const historicalEntries = manual
      ? availableHistoricalEntries(snapshot, config, clock()).filter(item => !currentIds.has(candidateId(item)))
      : [];
    const pool = boundedCandidateEntries([...currentEntries, ...historicalEntries]);
    if (!pool.length) {
      throw operationalError(
        "NO_FRONTEND_CANDIDATES",
        "No eligible current or historical internships are available",
        {
          postCounter: snapshot.postCounter,
          threshold: config.postsPerPoll,
          historicalCandidates: historicalEntries.length,
          activePolls: activePollCount(snapshot),
        }
      );
    }
    const snapshotSequence = snapshot.deliverySequence;
    const reservation = await api.selectCandidate(pool.map(item => item.candidate));
    const selectedId = reservation.candidate?.id || reservation.internshipId;
    const advancesCycle = !manual || currentIds.has(selectedId);
    const localId = randomUUID();
    const operation = {
      localId,
      nonce: localId.replaceAll("-", "").slice(0, 25),
      channelId: config.pollChannelId,
      reservation,
      state: "reservation_pending",
      confirmationState: "not_started",
      messageId: null,
      guildId: null,
      answerMapping: null,
      openedAt: null,
      expiresAt: null,
      submissionId: null,
      cycleAdvanced: false,
      advancesCycle,
      candidateSource: advancesCycle ? "current" : "historical",
      manual,
      snapshotSequence,
      createdAt: clock().toISOString(),
      updatedAt: clock().toISOString(),
      retry: null,
      lastError: null,
    };
    await store.update(state => { state.polls[localId] = operation; });
    await store.update(state => {
      state.polls[localId].state = "posting";
      state.polls[localId].updatedAt = clock().toISOString();
    });
    let posted;
    try {
      posted = await pollService.post(reservation, operation);
    } catch (cause) {
      await store.update(state => {
        state.polls[localId].lastError = safeError(cause);
        state.polls[localId].updatedAt = clock().toISOString();
      });
      if (cause.discordSendAttempted === false) {
        try { await api.cancelCandidate(reservation.reservationId); } catch {}
        await store.update(state => { state.polls[localId].state = "cancelled"; });
      }
      throw cause;
    }
    await attachPostedPoll(localId, posted, snapshotSequence);
    try { await confirm(localId); }
    catch (cause) {
      await store.update(state => { state.polls[localId].lastError = safeError(cause); });
      logger.warn(`[Learning] Poll ${localId} awaits backend confirmation`);
    }
    return (await store.read()).polls[localId];
  }

  function maybeSchedule() {
    if (scheduleLock) {
      return scheduleLockKind === "manual"
        ? scheduleLock.then(() => maybeSchedule())
        : scheduleLock;
    }
    scheduleLockKind = "automatic";
    scheduleLock = (async () => {
      const state = await store.read();
      if (state.postCounter < config.postsPerPoll) return null;
      return createPoll({ manual: false });
    })().finally(() => { scheduleLock = null; scheduleLockKind = null; });
    return scheduleLock;
  }

  function createManualPoll() {
    if (scheduleLock) {
      return Promise.reject(operationalError(
        "POLL_CREATION_IN_PROGRESS",
        `Another ${scheduleLockKind || "poll"} creation operation is already in progress`
      ));
    }
    scheduleLockKind = "manual";
    scheduleLock = createPoll({ manual: true })
      .finally(() => { scheduleLock = null; scheduleLockKind = null; });
    return scheduleLock;
  }

  async function reconcilePosting(poll) {
    let posted;
    try { posted = await pollService.findByNonce(poll); }
    catch (cause) { throw cause; }
    if (!posted) {
      const age = clock().getTime() - Date.parse(poll.createdAt);
      if (age >= 29 * 60 * 1000) {
        try { await api.cancelCandidate(poll.reservation.reservationId); } catch {}
        await store.update(state => {
          state.polls[poll.localId].state = "cancelled";
          state.polls[poll.localId].updatedAt = clock().toISOString();
        });
        return;
      }
      posted = await pollService.post(poll.reservation, poll);
    }
    await attachPostedPoll(poll.localId, posted, poll.snapshotSequence);
    await confirm(poll.localId);
  }

  async function cancelDeleted(poll) {
    try { await api.cancelCandidate(poll.reservation.reservationId); } catch {}
    await store.update(state => {
      const current = state.polls[poll.localId];
      current.state = "cancelled";
      current.lastError = { code: "DISCORD_POLL_DELETED", message: "Discord poll was deleted", at: clock().toISOString() };
      current.updatedAt = clock().toISOString();
    });
  }

  async function reconcilePoll(poll) {
    if (["reservation_pending", "posting"].includes(poll.state)) return reconcilePosting(poll);
    if (poll.state === "posted_unconfirmed") await confirm(poll.localId);
    const refreshed = (await store.read()).polls[poll.localId];
    if (!refreshed || !["active", "awaiting_final_results"].includes(refreshed.state)) return;
    let message;
    try { message = await pollService.fetchMessage(refreshed); }
    catch (cause) {
      if (cause?.code === 10008 || cause?.rawError?.code === 10008) return cancelDeleted(refreshed);
      throw cause;
    }
    if (!message.poll?.resultsFinalized) {
      if (clock().getTime() >= Date.parse(refreshed.expiresAt)) {
        await store.update(state => { state.polls[refreshed.localId].state = "awaiting_final_results"; });
      }
      return;
    }
    const aggregate = await voteCollector.collect(message, refreshed);
    const closedAt = message.poll.expiresAt instanceof Date && message.poll.expiresAt > new Date(refreshed.openedAt)
      ? message.poll.expiresAt.toISOString() : clock().toISOString();
    const submissionId = refreshed.submissionId || randomUUID();
    const payload = buildFeedback(refreshed, aggregate, { submissionId, closedAt });
    await store.update(state => {
      const current = state.polls[refreshed.localId];
      current.submissionId = submissionId;
      current.state = "feedback_queued";
      current.aggregate = aggregate;
      current.closedAt = closedAt;
      current.updatedAt = clock().toISOString();
      state.feedbackQueue[submissionId] = {
        submissionId, localPollId: refreshed.localId, payload, attempts: 0,
        nextAttemptAt: clock().toISOString(), createdAt: clock().toISOString(), lastError: null,
      };
    });
  }

  async function reconcile() {
    const state = await store.read();
    for (const poll of Object.values(state.polls)) {
      if (!["reservation_pending", "posting", "posted_unconfirmed", "active", "awaiting_final_results"].includes(poll.state)) continue;
      try { await reconcilePoll(poll); }
      catch (cause) {
        await store.update(next => {
          const current = next.polls[poll.localId];
          if (current) current.lastError = safeError(cause);
        });
      }
    }
  }

  async function queueNotification(notification) {
    await store.update(state => {
      if (!state.notifications[notification.id]) state.notifications[notification.id] = notification;
    });
  }

  async function deliverFeedback() {
    const state = await store.read();
    const now = clock().getTime();
    for (const item of Object.values(state.feedbackQueue)) {
      if (Date.parse(item.nextAttemptAt) > now) continue;
      try {
        const result = await api.feedback(item.payload);
        await store.update(next => {
          const queued = next.feedbackQueue[item.submissionId];
          if (!queued) return;
          const poll = next.polls[queued.localPollId];
          poll.state = "feedback_delivered";
          poll.feedbackAcknowledgment = result;
          poll.updatedAt = clock().toISOString();
          delete next.feedbackQueue[item.submissionId];
          const id = `closure:${item.submissionId}`;
          next.notifications[id] = {
            id, kind: "closure", channelId: poll.channelId, content: closureText(result),
            attempts: 0, nextAttemptAt: clock().toISOString(), createdAt: clock().toISOString(),
          };
        });
      } catch (cause) {
        const code = errorCode(cause);
        await store.update(next => {
          const queued = next.feedbackQueue[item.submissionId];
          if (!queued) return;
          if (PERMANENT_FEEDBACK_ERRORS.has(code)) {
            next.deadLetters[item.submissionId] = { ...queued, failedAt: clock().toISOString(), error: safeError(cause) };
            const poll = next.polls[queued.localPollId];
            if (poll) poll.state = "requires_review";
            delete next.feedbackQueue[item.submissionId];
          } else {
            queued.attempts += 1;
            queued.lastError = safeError(cause);
            const delay = Math.min(config.retryMaxMs, config.retryBaseMs * 2 ** Math.min(queued.attempts - 1, 10));
            queued.nextAttemptAt = new Date(clock().getTime() + delay).toISOString();
          }
        });
      }
    }
  }

  async function retrieveEvents() {
    let state = await store.read();
    let cursor = state.eventCursor;
    for (;;) {
      const page = await api.events(cursor, config.eventPageSize);
      if (!page.events.length) break;
      if (page.nextCursor === cursor) throw new Error("Learning event cursor did not advance");
      await store.update(next => {
        const processed = new Set(next.processedEventIds);
        for (const event of page.events) {
          if (processed.has(event.id)) continue;
          const id = `event:${event.id}`;
          next.notifications[id] = {
            id, kind: "event", eventId: event.id, channelId: config.adminChannelId,
            content: eventText(event), attempts: 0, nextAttemptAt: clock().toISOString(),
            createdAt: clock().toISOString(),
          };
          processed.add(event.id);
          next.processedEventIds.push(event.id);
        }
        if (next.processedEventIds.length > 5000) next.processedEventIds.splice(0, next.processedEventIds.length - 5000);
        next.eventCursor = page.nextCursor;
      });
      cursor = page.nextCursor;
      if (page.events.length < config.eventPageSize) break;
    }
  }

  async function deliverNotifications() {
    const state = await store.read();
    for (const notification of Object.values(state.notifications)) {
      if (Date.parse(notification.nextAttemptAt) > clock().getTime() || !notification.channelId) continue;
      try {
        await pollService.send(notification.channelId, { content: notification.content });
        await store.update(next => { delete next.notifications[notification.id]; });
      } catch (cause) {
        await store.update(next => {
          const current = next.notifications[notification.id];
          if (!current) return;
          current.attempts += 1;
          current.lastError = safeError(cause);
          const delay = Math.min(config.retryMaxMs, config.retryBaseMs * 2 ** Math.min(current.attempts - 1, 10));
          current.nextAttemptAt = new Date(clock().getTime() + delay).toISOString();
        });
      }
    }
  }

  async function statusSnapshot({ refresh = false } = {}) {
    if (refresh) {
      try { await syncStatus(); } catch (cause) { await setLastError(cause); }
    }
    const state = await store.read();
    const currentEntries = availableCurrentEntries(state, config, clock());
    const currentIds = new Set(currentEntries.map(candidateId));
    const historicalEntries = availableHistoricalEntries(state, config, clock())
      .filter(item => !currentIds.has(candidateId(item)));
    return {
      backend: state.lastBackendStatus,
      statusSyncedAt: state.statusSyncedAt,
      activePolls: activePollCount(state),
      candidatePoolSize: currentEntries.length,
      currentCandidatePoolSize: currentEntries.length,
      historicalCandidatePoolSize: historicalEntries.length,
      postCounter: state.postCounter,
      threshold: config.postsPerPoll,
      pendingConfirmations: Object.values(state.polls).filter(item => item.state === "posted_unconfirmed").length,
      pendingFeedback: Object.keys(state.feedbackQueue).length,
      deadLetters: Object.keys(state.deadLetters).length,
      pendingNotifications: Object.keys(state.notifications).length,
      lastError: state.lastError,
    };
  }

  async function setEnabled(enabled) {
    const result = await api.setEnabled(enabled);
    await syncStatus();
    return result;
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    await store.initialize();
    const startupOperations = [syncStatus, reconcile, deliverFeedback,
      ...(config.eventRetrievalEnabled === false ? [] : [retrieveEvents]), deliverNotifications];
    for (const operation of startupOperations) {
      try { await operation(); } catch (cause) { await setLastError(cause); }
    }
    const recurring = [
      [config.reconciliationIntervalMs, reconcile],
      ...(config.feedbackRetriesEnabled === false ? [] : [[config.feedbackIntervalMs, deliverFeedback]]),
      [config.statusIntervalMs, syncStatus],
      ...(config.eventRetrievalEnabled === false ? [] : [[config.eventIntervalMs, retrieveEvents]]),
      [config.recoveryIntervalMs, deliverNotifications],
    ];
    for (const [interval, operation] of recurring) {
      intervals.push(timers.setInterval(() => {
        if (stopped) return;
        void operation().catch(setLastError);
      }, interval));
    }
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    for (const handle of intervals.splice(0)) timers.clearInterval(handle);
    if (scheduleLock) await scheduleLock.catch(() => {});
    await store.read();
  }

  return {
    createManualPoll,
    deliverFeedback,
    deliverNotifications,
    getModels: () => api.models(),
    getStatus: statusSnapshot,
    maybeSchedule,
    promote: version => api.promote(version),
    reconcile,
    recordDigestDelivery,
    recordManualDelivery,
    retrieveEvents,
    review: value => api.review(value),
    rollback: version => api.rollback(version),
    setEnabled,
    start,
    stop,
    train: () => api.train(),
  };
}

module.exports = {
  MAX_CANDIDATE_REQUEST_BYTES, MAX_HISTORICAL_CANDIDATES, PERMANENT_FEEDBACK_ERRORS,
  availableHistoricalEntries, boundedCandidateEntries, closureText,
  createLearningCoordinator, eligibleCandidate, eventText,
};
