# Phase 4C end-to-end and failure-recovery handoff

This is a procedure for the subsequent isolated integration phase. It has not been executed against a live Discord guild or production learning state as part of Phase 4B.

## 1. Isolated prerequisites

Use a test Discord guild, test channels, a non-production backend state directory, and a disposable frontend state file. Do not point these checks at production runtime data or the production internship channel.

Bot permissions:

- View Channel
- Send Messages
- Send Polls
- Read Message History
- Embed Links

Create one poll channel and one private administrator channel. Record their IDs. Confirm the bot can see the guild and fetch individual guild members.

Set frontend environment:

```sh
DISCORD_TOKEN=<test-bot-token>
INTERNSHIP_CHANNEL_ID=<test-digest-channel>
LEARNING_POLL_CHANNEL_ID=<test-poll-channel>
LEARNING_ADMIN_CHANNEL_ID=<test-admin-channel>
LEARNING_STATE_PATH=/private/tmp/internship-learning-phase4c/frontend-state.json
ML_LEARNING_MANAGEMENT_TOKEN=<isolated-shared-secret>
RUN_ON_STARTUP=false
```

Set backend environment from `discord-backends/ml`:

```sh
ML_LEARNING_STATE_DIR=/private/tmp/internship-learning-phase4c/backend-state
ML_LEARNING_MANAGEMENT_TOKEN=<same-isolated-shared-secret>
ML_LEARNING_ENABLED=false
```

Use the backend's documented Python environment. From `discord-backends`, start the existing ML service; do not create another listener:

```sh
python -m ml.main
```

From `discord-bots`, start the Internship Bot:

```sh
node bots/internships/index.js
```

Verify ordinary `/status` and `/ml status` first. Production classification must still return results before learning is enabled.

## 2. Native poll and voter retrieval

1. Run `/learn status`; it should report Disabled.
2. Run `/learn enable`; require a backend acknowledgment.
3. Feed controlled ML-classified fixtures through an isolated scheduled-digest invocation until the post counter reaches ten.
4. Confirm one native 24-hour multi-select poll appears with ten options and no predictions or confidence values.
5. Confirm another ten controlled deliveries can create a second poll while the first remains active.
6. Cast controlled ballots: one single-category, one multi-category, one None-only, and one None-plus-category.
7. End the poll through Discord for test speed, or temporarily use a one-hour duration in the isolated configuration.
8. Wait until Discord marks results finalized; local expiry alone is not sufficient.
9. Confirm voter retrieval follows additional pages by using more than 100 voters when a suitable test guild is available. Otherwise retain pagination as automated-only verification and record that live pagination scale was not exercised.
10. Confirm the invalid None-plus-category ballot is excluded entirely and user IDs do not appear in frontend JSON or backend payload logs.

## 3. Feedback ingestion and idempotency

1. Inspect isolated frontend state after closure: the complete aggregate payload must exist before submission.
2. Confirm backend raw feedback contains the same submission, poll, reservation, model, and aggregate counts.
3. Capture backend counters, then replay the exact `learning_feedback` payload with the same `submissionId` through an isolated client.
4. Confirm `idempotent=true` and counters do not increment.
5. Confirm the public summary distinguishes training, evaluation, rejected, and pending-review states.

## 4. Automatic retraining after 15 accepted training examples

Backend partition assignment is deterministic by normalized title group. Use controlled distinct title fixtures that map to the training partition; do not alter backend partition logic.

1. Submit feedback meeting backend voter, consensus, and resolved-label requirements until `acceptedTrainingFeedbackCount` adds 15 new examples.
2. Confirm evaluation-partition examples do not increment the training threshold.
3. Observe `training_started` in the admin channel and `/learn status`.
4. Confirm the frontend command returns immediately while the worker runs.
5. Observe `training_completed` and candidate evaluation notification.
6. Verify ordinary production-format classification continues during worker execution.

## 5. Insufficient evaluation rejection

Use an isolated backend configuration/fixture set that has fewer than the required evaluation examples or resolved labels. Request manual training if necessary. Confirm:

- a candidate can train but evaluation reports insufficient support;
- `promotionEligibility` is false;
- `/learn promote <version>` returns the backend rejection; and
- the frontend offers no bypass.

Do not weaken backend gates for a production run. Controlled overrides belong only in isolated fixtures.

## 6. Eligible promotion

Prepare controlled training and evaluation fixtures that satisfy every backend support and metric gate. Keep automatic promotion configured as intended for the fixture.

1. Record active model version before training.
2. Complete the accepted-feedback threshold.
3. Confirm candidate evaluation reports the actual macro F2, precision, support, and eligibility fields supplied by the backend.
4. Confirm automatic promotion or an explicit `/learn promote <version>` changes `activeModelVersion` only after backend approval.
5. Classify a controlled internship and confirm the response carries the new model version.

## 7. Activation failure and rollback

Use a controlled fixture or backend test hook that makes candidate artifact health validation fail without damaging production artifacts.

1. Attempt activation.
2. Confirm `activation_failed` appears in the admin channel.
3. Confirm the prior inference tuple remains active and ordinary classification succeeds.
4. With a successfully promoted retained model, run `/learn rollback <previousVersion>`.
5. Confirm the backend result, `rollback_completed` notification, active version, and a healthy classification request.

## 8. Backend outage recovery

1. Confirm a poll at the backend, then stop the ML backend before the poll closes.
2. Close/finalize the poll.
3. Confirm the frontend persists one feedback queue item with a stable submission ID.
4. Restart the backend.
5. Confirm the unchanged payload is accepted once, the queue clears only after acknowledgment, and the closure summary follows.
6. Repeat with a timeout immediately after backend commit; the retry must return idempotently without incrementing counters twice.

## 9. Bot restart recovery

Exercise restarts at each boundary:

- after reservation but before Discord send;
- after Discord send but before local message-ID persistence;
- after local poll persistence but before backend confirmation;
- while a poll is active;
- after Discord closure but before collection;
- after feedback queue persistence but before delivery; and
- after backend acknowledgment but before closure notification.

For the ambiguous send case, confirm the nonce search finds the existing recent message. Record the documented residual window if the message is outside the recent 100-message search.

No restart should create a replacement merely because the process restarted. No persisted voter IDs should appear.

## 10. Worker termination recovery

Terminate the backend training worker using an isolated fixture, not the bot process. Restart the backend and confirm its orchestration records interruption/retry according to backend policy. The frontend should continue classification, status polling, feedback queuing, and event retrieval throughout.

Then stop the frontend during event or notification handling and restart it. Confirm event cursor/notification state resumes. One duplicate Discord notification is possible only in the documented send-before-ack crash window.

## 11. Production-compatibility gate

Before any production enablement, run the complete frontend and backend automated suites, then verify in the isolated guild:

- seven-internship digest count, quotas, ranking, history, source label, and schedule are unchanged;
- `/ml disable` immediately forces legacy classification while learning status and confirmed feedback remain operational;
- `/learn disable` stops new polls but not classification or confirmed feedback;
- mute stops new digest/poll creation while active-poll recovery and feedback delivery continue;
- résumé backend commands and controls are unchanged;
- no Brotherhood Bot file or behavior changed; and
- graceful shutdown leaves active polls open and queues recoverable.

Keep production backend learning disabled until every live check is recorded with timestamps, fixture identities, observed model versions, and pass/fail evidence.
