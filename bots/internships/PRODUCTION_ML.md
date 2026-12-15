# Production ML classification integration

## Architecture and lifecycle

`index.js` is the composition root. It creates exactly one ML TCP client and one
classification coordinator per Internship Bot process, then injects the coordinator
into one retrieval service. The client is lazy: bot login, command routing, cron
registration, and the independent résumé backend do not wait for the ML service.

```text
index.js
  ├─ résumé BackendClient (independent socket/state/recovery)
  └─ MLClient → classification coordinator → retrieval service
                                            ├─ manual commands
                                            └─ scheduled digest
```

The six compatible public functions remain no-argument functions returning original
internship arrays:

```js
const {
  getCurrentInternships,
  getCurrentCSInternships,
  getCurrentCEInternships,
  getCurrentEEInternships,
  getCurrentMEInternships,
  getCurrentBMInternships,
} = require("./services/getCurrentInternships");
```

Because those historical exports accept no dependency parameter, the composition root
configures their module-local backing service once. This narrow compatibility binding is
not a general service registry: factories and operation dependencies remain explicit,
and no classifications or metadata are stored in it.

Corresponding `*Detailed` functions return the selected records, their unified
classification records, the complete classification result, parsed records, and the
requested field. Internal multi-field operations call `classifyCurrentInternships()`
once and reuse its result with `selectDetailed()`. This is operation-local reuse; there
is no cache, request coalescing, batch splitting, or mutation of internship records.

Every operation reads the repository, parses all active/visible records, submits the
complete parsed batch to the coordinator, then applies the established U.S. location,
identity deduplication, stable equal-date ordering, and newest-first selection rules.
ML categories `cybersecurity` and `information_technology_systems` remain recognized
but map to no active retrieval field. Legacy fallback preserves the existing broad CE
predicate and the general-engineering gate for EE and BM.

On `SIGINT`, `SIGTERM`, or the owner `/kill` command, the single lifecycle controller
cancels pending ML command notifications, shuts down the ML client, disconnects the
résumé backend, destroys Discord, and exits. Shutdown is idempotent.

## Classification provenance

Provenance is taken from the unified classification records associated by original
object reference with the internships actually displayed. It is never inferred from
current enablement, socket status, keywords, or the whole batch:

- only ML records: `Classification: Machine Learning`
- only fallback records: `Classification: Keyword-Based`
- both sources: `Classification: Machine Learning + Keyword-Based`
- no displayed records: no source label

Thus a mixed 500-record batch whose five displayed records are all ML decisions shows
the Machine Learning label, not the mixed label.

## Scheduled digest

The scheduled operation reads, parses, and classifies once. If the bot is muted, the
composition root skips that entire operation. Otherwise the allocator:

1. Selects eligible `general` records using existing U.S., deduplication, and date rules.
2. Excludes every sent-history source ID and legacy-derived identity. Sent records are
   never reintroduced to fill a scheduled digest.
3. Uses a bounded dynamic-programming search over capped category counts. It maximizes
   fulfilled quota units, then fully met categories, then uses the fewest quota records,
   with lexicographically newer candidate positions as the final tie-breaker.
4. Fills remaining slots without replacement from the configured number of newest
   unselected candidates using an injectable RNG.
5. Assigns each record one display group using CS, EE, ME, CE, BM, Other order. A
   multi-label record uses its first field in that order, appears once, retains all
   effective labels, and counts once toward every applicable quota.
6. Sorts records newest-first inside each nonempty group.

Examples with the default CS=2, EE=1, ME=1 minimums:

- Four single-label records may fill the quotas, leaving three random positions.
- `[CS, EE]` plus `[CS, ME]` fills every quota with two records, leaving five random
  positions.
- If ME is unavailable, feasible CS and EE quota units are selected and the other
  positions are filled normally; the unmet ME count is logged.
- If only four eligible unsent records exist, all four are posted. Nothing is fabricated
  or reposted.

History is saved only after the one Discord embed is delivered successfully. A delivery
failure leaves history unchanged. The older manual field-command helper intentionally
retains its existing history behavior; the strict no-repost policy applies to scheduled
digests.

Configuration in `config.json`:

```json
{
  "digest": {
    "limit": 7,
    "minimumCategories": { "cs": 2, "ee": 1, "me": 1 },
    "randomCandidatePoolSize": 20
  }
}
```

`limit` is 1–25 (the Discord embed-field maximum), pool size is positive, category
minimums are nonnegative integers no larger than the limit, and supported keys are
`cs`, `ee`, `me`, `ce`, and `bm`. The sum may exceed the limit because labels overlap.

## Runtime commands and persistence

The configured `BOT_OWNER_ID` can use:

```text
@Internship Job Bot /ml
@Internship Job Bot /ml status
@Internship Job Bot /ml disable
@Internship Job Bot /ml enable
```

`/ml` prints dynamically generated mention syntax. `/ml status` is observational and
does not connect or classify. It distinguishes enablement, TCP connectivity, active
recovery, exhausted recovery, and expected fallback without exposing host, port, or
credentials. The public `/status` retains its résumé backend fields and adds concise ML
enablement and connection lines.

`/ml enable` persists `true`, enables the shared client, immediately replies that it is
attempting to connect, and calls `connectOrRecover({restartRecovery:true})`. The client
performs one immediate transport attempt followed by its configured fast and slow
recovery stages. Discord receives one later success or exhaustion reply, never one per
attempt. A success means TCP transport was established, not that model readiness was
proven. Repeating enable while disconnected cancels the earlier cycle/notification and
starts one replacement cycle. Exhaustion leaves ML enabled so later classifications can
fall back and future operations can attempt connection again.

`/ml disable` first persists `false`, then disables the shared client, closes its socket,
cancels recovery, and suppresses stale enable replies. Persistence-first ordering means
a failed save produces the normal generic command error and does not change in-memory
enablement. The résumé backend is unaffected.

`data/mlState.json` stores only `{ "enabled": boolean }`. Precedence is a valid persisted
value, then validated `config.json`/environment ML enablement, then the Phase 1 default.
Missing or invalid state uses the configured value and invalid/read failures are warned.
No socket, result, request, or recovery state is persisted.

Phase 1 adds this backward-compatible method:

```js
const outcome = await mlClient.connectOrRecover({ restartRecovery: true });
// { status: "connected" | "exhausted" | "cancelled", reason?, ...status }
```

It reuses the one recovery scheduler and sends no fabricated health request.

## Tests and smoke verification

Run from the repository root:

```sh
npm test
node --test --test-reporter=spec bots/internships/ml-api/tests/*.test.js
node --test --test-reporter=spec bots/internships/classification/tests/*.test.js
node --test --test-reporter=spec bots/internships/production/tests/*.test.js
node bots/internships/test-scripts/production-ml-smoke.js
```

The first four are isolated automated suites. Controlled TCP tests bind loopback only.
The production smoke command reads the current complete repository, uses the same
retrieval service, classifies once, selects all six fields from that result, allocates a
digest with empty in-memory history, prints performance/diagnostic JSON, sends no
Discord message, and writes no runtime/history state.

For a manual same-client outage test, start the ML service yourself and run:

```sh
node bots/internships/test-scripts/production-ml-smoke.js --outage
```

At the prompts, stop the service, continue to observe full-batch keyword fallback,
restart it, and continue to observe transport restoration and ML classification. The
harness never controls the service and retains the same client/coordinator throughout.

Manual Discord checklist:

1. Run `/ml`, `/ml status`, `/ml disable`, `/ml enable`, and `/status`.
2. Recheck `/backend`, `/backend status`, general `/latest`, `/cs`, `/ce`, `/ee`, `/me`,
   and `/bm`.
3. Confirm source labels, five-result manual formatting, application links, and no source
   label for empty responses.
4. Trigger a safe scheduled run and verify up to seven unique records, CS/EE/ME quotas,
   group order, one appearance with all labels for multi-label records, and no reposts.
5. Restart the bot after disable and enable operations to verify state precedence.
6. With the service unavailable, verify the immediate enable acknowledgment and one
   exhaustion follow-up; restore it and verify one connection follow-up.

## Deployment and troubleshooting

On the production Linux host, update the bot code through the normal deployment process,
merge the new `digest` object into the private `config.json`, preserve `.env`, ensure the
bot account can write `bots/internships/data`, run the four automated suites, and restart
only the Internship Bot process during an approved maintenance window. No PM2 config,
installer, backend model, or backend service change is required.

- A disconnected but enabled status is normal during outage; retrieval uses fallback.
- `recovery_exhausted` does not disable ML; a later classification or `/ml enable` can
  initiate a fresh cycle.
- The client never splits batches. More than `maxBatchSize` or the frame limit causes
  full-batch legacy fallback.
- There is no heartbeat. Connected status represents transport only.
- Repository failures propagate; they are not converted to empty results or cached data.
- Discord embeds allow at most 25 configured digest records.
