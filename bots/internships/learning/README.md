# Discord continuous-learning frontend

This directory implements the Internship Bot side of continuous learning. It does not train, calibrate, evaluate, select labels, calculate uncertainty, promote artifacts, or store the backend dataset. Those responsibilities remain in `discord-backends/ml`.

## Architecture

```text
scheduled/startup digest --successful send--> current + historical candidates + counter
manual internship command --successful send--> historical candidates only
                                                    |
                                                    v
shared ML TCP client --> learning API --> backend reservation
                                           |
                                           v
Discord native poll <--> lifecycle reconciliation --> final voter pagination
                                                    --> ballot aggregation
                                                    --> durable feedback queue
                                                    --> backend ingestion

backend event polling --> durable notification queue --> admin Discord channel
owner mention command --> /learn adapter ------------> backend management API
```

The classification and learning paths share the existing persistent, framed TCP client. `/ml disable` is a logical classification gate: retrieval immediately uses legacy classification, but the transport stays available for learning status, confirmed-poll feedback, and owner management. `/learn disable` changes backend-authoritative learning state and does not affect classification.

Module responsibilities:

- `api.js`: validated wrappers for every `learning_*` operation and management authorization injection.
- `config.js`: frontend-only timing, channel, threshold, retry, and state settings.
- `constants.js`: the nine canonical categories and ten Discord answer labels.
- `contracts.js`: outbound and inbound contract validation.
- `stateStore.js`: schema-versioned, serialized, atomic JSON persistence and backup recovery.
- `pollService.js`: native poll payloads, returned answer-ID capture, nonce reconciliation, message fetches, and notifications.
- `voteCollector.js`: finalized-result checks, answer-voter pagination, membership eligibility, ballot reconstruction, and aggregation.
- `feedbackBuilder.js`: exact backend payload construction from frozen reservation evidence.
- `coordinator.js`: candidate cycles, scheduling, reservation/poll lifecycle, recovery, delivery queues, events, and workers.
- `index.js`: dependency composition.

Existing retrieval, digest selection, ranking, quotas, history, and presentation remain independent of polling internals. Scheduled/startup digests and manual commands pass successful deliveries through the coordinator's shared registration interface. The caller selects whether a batch advances automatic polling. Learning failures are contained and do not turn a successful listing delivery into a command or digest failure.

## Configuration

`config.json` contains frontend behavior only:

| Setting | Default | Meaning |
|---|---:|---|
| `learning.postsPerPoll` | 10 | Successful scheduled internship deliveries per poll opportunity |
| `learning.pollDurationHours` | 24 | Native Discord poll duration |
| `learning.candidateMaxAgeMs` | 604800000 | Seven-day frontend candidate retention |
| `learning.historicalCandidateAgeDays` | 30 | Unpolled historical candidate retention, from 1 through 3650 days |
| `learning.reconciliationIntervalMs` | 300000 | Active/posting poll reconciliation |
| `learning.feedbackIntervalMs` | 60000 | Durable feedback delivery |
| `learning.statusIntervalMs` | 300000 | Backend status synchronization |
| `learning.eventIntervalMs` | 120000 | Backend lifecycle-event retrieval |
| `learning.recoveryIntervalMs` | 120000 | Notification recovery |
| `learning.statusStaleMs` | 120000 | Maximum cached status age before scheduling refresh |
| `learning.retryBaseMs` | 30000 | Initial application-level backoff |
| `learning.retryMaxMs` | 1800000 | Maximum application-level backoff |
| `learning.maximumSimultaneousPolls` | `null` | Unlimited; any finite value is rejected |
| `learning.feedbackRetriesEnabled` | `true` | Run the periodic durable delivery worker |
| `learning.eventRetrievalEnabled` | `true` | Retrieve backend lifecycle events |

Environment variables:

| Variable | Required | Purpose |
|---|---|---|
| `ML_LEARNING_MANAGEMENT_TOKEN` | For management only | Same secret configured on the ML backend |
| `LEARNING_POLL_CHANNEL_ID` | No | Poll channel; defaults to `INTERNSHIP_CHANNEL_ID` |
| `LEARNING_ADMIN_CHANNEL_ID` | Recommended | Training, evaluation, promotion, activation, and rollback notifications |
| `LEARNING_STATE_PATH` | No | Runtime state file; defaults to `bots/internships/data/learningState.json` |
| `LEARNING_POSTS_PER_POLL` | No | Environment override for the threshold |
| `LEARNING_POLL_DURATION_HOURS` | No | Environment override, 1–768 hours |
| `LEARNING_CANDIDATE_MAX_AGE_MS` | No | Environment override for candidate retention |
| `LEARNING_HISTORICAL_CANDIDATE_AGE_DAYS` | No | Historical candidate retention override, 1–3650 days |

Environment variables take precedence over `config.json`, which takes
precedence over the defaults above. Configuration changes require a frontend
restart.

The frontend has no independent learning-enabled flag. It caches backend status for observation and safe scheduling. Consensus, voter minimums, resolved-label minimums, uncertainty policy, exploration, retraining thresholds, evaluation support, promotion gates, and retention are intentionally absent from frontend configuration.

The management token is held only in the API adapter closure. It is never persisted, printed in status, included in exception text, or placed in notifications.

## Classification metadata and candidates

Valid non-abstaining ML results preserve `modelVersion`, complete `probabilities`, complete `uncertainty`, and `overallUncertainty`. Genuine zero-feature abstentions preserve `modelVersion` and `learningMetadata.zeroFeatureAbstention` without fabricated maps. Classification remains usable if older or malformed additive learning metadata is absent, but that record is ineligible for learning. Legacy-only decisions are never candidates.

Only successfully delivered internships are tracked. Scheduled and startup digest
deliveries advance the durable automatic post counter and can enter both the
current and historical pools. Successful `/latest`, `/cs`, `/ce`, `/ee`, `/me`,
and `/bm` replies can enter only the historical pool: they never advance the
automatic counter, enter the current pool solely through manual delivery, or
trigger scheduling. Each multi-internship reply is registered as one persisted
batch after Discord confirms the send. The stable delivery key combines channel,
Discord message, and internship identity, so replayed callbacks do not count
twice.

Manual registration reuses the detailed classification result already produced
by retrieval; it performs no second inference and exposes no ML evidence in the
Discord reply. Records must satisfy the existing candidate contract. Genuine ML
results retain their original categories, model version, probability and
uncertainty maps, and overall uncertainty. Genuine zero-feature abstentions
retain their established abstention marker without fabricated maps. Mixed-source
records remain eligible only when genuine ML evidence independently satisfies
that contract. Legacy-only fallback listings are still delivered and saved to
ordinary sent history, but no learning evidence is invented for them.

Current-cycle candidates expire after seven days. Historical candidates default
to 30-day retention, are deduplicated by the existing stable internship
identity, and are capped at the newest 10,000 entries. Repeated manual delivery
does not refresh an identity's original retention timestamp. If that identity is
later delivered by a scheduled/startup digest, it still advances normal cycle
progress and enters the current pool; its newer validated metadata may replace
the historical copy without extending the original historical retention window.
Candidates selected for an active or completed poll are excluded. Ordinary `sentInternships.json`
history lacks model version, probabilities, and uncertainty, so it is never
used to reconstruct learning candidates. The frontend sends the backend only
approved candidate fields and does no uncertainty ranking, title grouping,
cooldown, or duplicate-title policy. Combined manual-poll submissions are
bounded to 10,000 candidates and below the default 16 MiB TCP frame budget.

## Poll scheduling and cycle policy

At the configured successful-delivery threshold (seven in the current local
frontend configuration), the serialized scheduler checks:

1. authoritative backend learning status;
2. bot mute state;
3. threshold progress;
4. an eligible candidate pool;
5. backend reachability and reservation success; and
6. a usable Discord poll channel.

Every failed or deferred attempt preserves counter and pool progress. Active polls do not block another opportunity. A successful Discord poll creation advances the collection boundary: all deliveries at or before the scheduling snapshot are consumed, while deliveries recorded concurrently after the snapshot remain in the new cycle. This avoids stale candidates and does not lose concurrent posts.

`/learn poll` bypasses only the numeric threshold. It combines deduplicated
current-cycle and unpolled historical candidates, then delegates selection to
the existing backend policy. Backend enablement, normalized-title eligibility,
duplicate and cooldown rules, uncertainty/exploration policy, reservation, and
Discord validation still apply. If the backend selects a current-cycle
candidate, the successful poll consumes the current snapshot by the same
boundary rule as before. If it selects a historical-only candidate, the
automatic counter and current pool remain unchanged. Failed creation consumes
neither pool.

Automatic scheduling never uses historical candidates and cannot be triggered
by historical pool size. Automatic and manual creation share one lock so only
one reservation/posting operation begins at a time.

For the common manual workflow, run `/cs` twice to deliver up to ten distinct
internships, then run `/learn poll`. ML-qualified deliveries are available from
the historical pool and are submitted to the backend's existing selector. The
automatic post counter remains unchanged throughout; poll creation still
depends on backend enablement and eligibility.

When muted, no new automatic polls are created. Reconciliation, final-result collection, feedback delivery, events, and notifications continue.

## Native poll presentation

The installed Discord.js 14.26.4 supports native poll creation, `resultsFinalized`, message refetch, and answer-voter fetching with `after` pagination. Discord supports at most ten answers, exactly matching the nine canonical categories plus `None of the Above`. The implementation persists returned answer IDs and never infers them from order.

The poll message includes title, company, optional location, application link, a short learning explanation, and the None-only rule. It does not include original predictions, probabilities, uncertainty, or selection method. Poll messages disable all mention parsing.

The current answer labels are:

1. Software Engineering
2. Machine Learning / AI
3. Data Science / Analytics
4. Cybersecurity
5. Electrical Engineering
6. Mechanical Engineering
7. Biomedical Engineering
8. Information Technology / Systems
9. Computer Engineering
10. None of the Above

## Reservation and poll lifecycle

Local states include `reservation_pending`, `posting`, `posted_unconfirmed`, `active`, `awaiting_final_results`, `feedback_queued`, `feedback_delivered`, `cancelled`, and `requires_review`.

Before sending, the coordinator persists a posting intent containing the reservation, local operation ID, stable nonce, channel, cycle snapshot, and timestamps. The Discord request uses `enforceNonce`. After Discord responds, message/guild/channel IDs and the actual answer map are persisted before confirmation is required. Confirmation retries use the same reservation/message pair.

At startup and periodically, recovery:

- searches the most recent 100 channel messages for an unresolved intent nonce;
- reuses the returned poll rather than creating a replacement;
- safely retries the same nonce while the pending reservation is young;
- retries pending backend confirmations;
- refetches every active Discord message;
- waits for `resultsFinalized`, not just local expiry;
- collects polls that closed while the process was offline; and
- distinguishes a Discord `Unknown Message` deletion from transient access/API errors.

A definitively deleted poll is cancelled locally and released at the backend when possible. Inaccessible or rate-limited polls are retained; they are never converted to zero-vote feedback.

There is no cross-system atomic transaction. The stable nonce and recent-message search close the normal send/persist crash window. A residual ambiguity remains if Discord accepted a poll, the process died before saving the returned ID, the message is no longer in the most recent 100 messages, and Discord's nonce-deduplication window has elapsed. The implementation does not claim exact-once Discord message creation in that case; evidence is retained for review rather than associating another candidate.

## Final voter collection and privacy

Final collection refetches the poll and requires `resultsFinalized === true`. For every answer it fetches voters in pages of 100 using the final user ID as `after`, deduplicates IDs, detects stalled pagination, and requires the fetched unique count to equal Discord's finalized answer count.

The temporary ballot map is `user ID -> selected answer IDs`. A user is eligible when the returned Discord user is not a bot and an individual guild-member lookup confirms the user is still in the guild at collection time. A member who left before collection is excluded. Any other membership-verification failure makes collection incomplete and retryable; it is not silently accepted.

Unknown answers and None-plus-category selections invalidate the entire ballot. A valid multi-select voter contributes once to `validVoters` and once to each chosen category. Category totals may therefore exceed the unique-voter denominator. A finalized zero-valid-voter poll is still queued and submitted.

User IDs live only in the in-memory reconstruction map. Persisted state and backend payloads contain aggregates only.

## Feedback delivery

Feedback is built from the original backend reservation, never from reclassification. Model version, original canonical labels, optional probability/uncertainty evidence, selection method, and internship identity remain frozen.

The submission UUID is generated once. The complete logical payload is durably saved before the first request, and every retry is identical. Transport failures use bounded application-level backoff while the shared TCP client handles connection recovery. `accepted_training`, `accepted_evaluation`, `rejected`, and `pending_review` are all successful acknowledgments and stop retries.

Permanent backend validation errors move the unchanged evidence into `deadLetters` and mark the poll `requires_review`. Conflicting payloads are never edited to force acceptance. Confirmed-poll feedback continues to deliver when learning or ML classification is disabled.

After acknowledgment, a separate durable notification posts the privacy-safe closure summary. It does not claim that retraining has occurred.

## State and recovery

The default state is `bots/internships/data/learningState.json`; tests always use temporary directories. State schema v2 adds the durable historical candidate pool, including candidates from qualifying manual deliveries. Schema v1 migrates explicitly on startup, preserving its current candidate pool as the initial history and retaining all polls, counters, confirmations, feedback, dead letters, event cursors, and notifications. Manual candidates survive restart once their successful Discord delivery has been registered. Candidates consumed before this feature cannot be reconstructed because the ordinary posting history lacks complete ML evidence. The store provides:

- schema versioning and strict startup validation;
- serialized concurrent updates;
- same-directory temporary-file replacement;
- file and directory synchronization where supported;
- a previous-generation backup;
- interrupted temporary-file recovery;
- stable operation, poll, reservation, submission, delivery, event, and notification IDs; and
- explicit refusal to reset if both primary and backup are corrupt.

State contains counters, candidates, cycle boundaries, polls, confirmations, aggregate feedback, queue/dead-letter entries, event cursor, notification queue, and last-known backend status. It never contains voter identities, the management secret, model artifacts, consensus state, or backend datasets.

## Commands

All commands use the existing owner-authorized mention-command framework:

- `/learn` — help/menu.
- `/learn status` — backend status plus distinct current-cycle and historical frontend candidate counts, automatic progress, polls, queues, and dead letters. Candidate counts do not guarantee backend eligibility.
- `/learn enable|disable` — backend-authoritative state change.
- `/learn poll` — manual poll from deduplicated current and historical frontend candidates, with backend-authoritative selection.
- `/learn train` — queue a backend job and return immediately.
- `/learn models` — active, previous, and candidate registry summary.
- `/learn promote <version>` — request eligible promotion; no frontend override.
- `/learn rollback <version>` — request retained rollback.
- `/learn review <id> approve|reject|invalidate [reason]`.
- `/learn review <id> correct <complete-labels-json> [reason]`.

The correction JSON must contain all nine category keys with `0`, `1`, or `null`. The backend CLI remains the safer authoritative interface for complex corrections.

`/status` includes concise learning availability, active-poll, and pending-feedback information. `/ml status` includes the active model when cached. `/help` advertises `/learn`.

## Lifecycle notifications

The frontend polls `learning_events`; it never expects unsolicited TCP messages. Each event is durably queued before the cursor advances. Stable event IDs suppress duplicate queueing after restart. Supported notifications include training start/completion/failure, candidate evaluation, promotion, activation failure, and rollback. Only fields actually supplied by the backend are displayed.

If the admin channel is missing, lifecycle notifications remain pending and `/learn status` exposes their count. If Discord accepts a notification immediately before the queue deletion is persisted, one duplicate notification can occur after restart; cross-system exactly-once delivery is not claimed.

## Startup, shutdown, and permissions

Learning starts after the Discord client is ready. Initialization errors are logged and isolated from retrieval and digest delivery. Graceful shutdown stops all intervals and awaits active scheduling before closing the shared ML client and Discord client. Active native polls are not ended and queued evidence is not discarded.

For a safe frontend restart, use the existing graceful shutdown path, keep
`LEARNING_STATE_PATH` unchanged, and start the same bot instance again. Do not
delete or edit the state file and do not end the Discord poll. Startup
reconciliation preserves and resumes active polls, pending confirmations,
feedback delivery, and notifications.

Required bot permissions in the poll and admin channels:

- View Channel
- Send Messages
- Send Polls
- Read Message History
- Embed Links (for ordinary internship digests)

The bot also needs access to fetch individual guild members for final eligibility checks. The existing Guilds, Guild Messages, and Message Content intents are sufficient because final collection is REST-driven and does not rely on vote gateway events.

## Testing

Run the full isolated frontend suite from the repository root:

```sh
node --test bots/internships/ml-api/tests/*.test.js \
  bots/internships/classification/tests/*.test.js \
  bots/internships/production/tests/*.test.js \
  bots/internships/services/tests/*.unit.js \
  bots/internships/services/tests/testConfig.js \
  bots/internships/learning/tests/*.test.js
```

TCP integration tests need permission to bind loopback. No automated test posts a real Discord poll or uses production runtime state.

See [PHASE4C_HANDOFF.md](PHASE4C_HANDOFF.md) for isolated live verification.
