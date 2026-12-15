# Internship classification coordinator

## Overview

This directory provides the independent Phase 2 classification pipeline. It
uses the Phase 1 ML client as the primary classifier and the existing keyword
predicates as fallback. It does not retrieve repository data, send Discord
messages, manage sockets, modify history, or integrate with production
consumers. Those consumers remain on their existing legacy path until Phase 3.

## Modules

```text
classification/
├── categoryMapping.js   nine ML categories to six active retrieval fields
├── mlAdapter.js         stable request identities and partial-result interpretation
├── legacyAdapter.js     composition of unchanged exported legacy predicates
├── coordinator.js       primary/fallback policy and operation diagnostics
├── selection.js         existing U.S./dedupe/date/limit processing reuse
├── index.js             public CommonJS exports
├── smoke-test.js        optional live Phase 2 verification
├── README.md
└── tests/               policy, selection, and real Phase 1 client tests
```

TCP framing, timeouts, persistent connections, and recovery remain exclusively
inside `../ml-api/`. The coordinator receives an existing client instance and
never constructs one per operation.

## Public API and dependency injection

```js
const { loadConfig } = require("../config");
const { createMLClient } = require("../ml-api");
const {
  createClassificationCoordinator,
  selectInternships,
} = require("./classification");

const mlClient = createMLClient(loadConfig().ml);
const coordinator = createClassificationCoordinator({ mlClient });

const result = await coordinator.classifyInternships(parsedInternships);
const csInternships = selectInternships(result, "cs", 5);

await mlClient.shutdown();
```

A future Phase 3 consumer can keep retrieval and parsing separate while using
the coordinator as follows:

```js
const { readInternshipRepo } = require("../repos/readInternshipRepo");
const { parseInternships } = require("../services/internshipParser");

const repositoryFile = await readInternshipRepo();
const internships = parseInternships(repositoryFile.content);
const classification = await coordinator.classifyInternships(internships);
const newestEE = selectInternships(classification, "ee", 5);

console.log(classification.source);
console.log(classification.diagnostics);
// newestEE contains only the original parsed internship objects.
```

Tests may inject any client exposing `request(tag, data)` and `isEnabled()` and
may inject `{info, warn}` logger methods plus a clock. Production defaults use
the repository's shared logger.

## Unified result contract

```js
{
  source: "ml" | "legacy" | "mixed" | "none",
  classifications: [{
    internship,                 // original object reference, never decorated
    identity,                   // stable existing or derived identity
    fields: ["general", "cs"], // effective current retrieval memberships
    source: "ml" | "legacy",
    ml: {                       // null when no individual ML result exists
      status: "classified",
      categories: ["software_engineering"]
    },
    fallback: {
      occurred: false,
      scope: null | "individual" | "batch",
      reason: null | "stable_machine_reason"
    }
  }],
  diagnostics: {
    inputCount,
    submittedToML,
    validML,
    noCategories,
    zeroFeatureAbstentions,
    individualLegacyFallbacks,
    fullBatchLegacyFallbacks,
    missingResults,
    duplicateResults,
    unexpectedResults,
    invalidResults,
    invalidInputIdentities,
    fullBatchFallbackReason,
    durationMs
  }
}
```

Empty input returns `source: "none"`, empty classifications, and zeroed
diagnostics without contacting ML or invoking ranking.

## Category mapping

| ML category | Effective fields |
| --- | --- |
| `software_engineering` | `general`, `cs` |
| `machine_learning_ai` | `general`, `cs` |
| `data_science_analytics` | `general`, `cs` |
| `computer_engineering` | `general`, `ce` |
| `electrical_engineering` | `general`, `ee` |
| `mechanical_engineering` | `general`, `me` |
| `biomedical_engineering` | `general`, `bm` |
| `cybersecurity` | none |
| `information_technology_systems` | none |

Cybersecurity and ITS remain recognized and preserved in `ml.categories`, but
they do not independently activate a current retrieval field. Mapping is
multi-label and centralized in `categoryMapping.js`.

## ML and legacy behavior

All unambiguous, structurally valid parsed records are submitted together. A
missing source ID uses the existing stable legacy identity. When duplicate
source IDs have distinct stable legacy identities, those identities are used
only in request copies for safe correlation. Truly ambiguous identical
identities receive individual legacy fallback; no positional or random ID is
created. Original records are never mutated.

The ML adapter associates responses by request ID, never response position. A
valid `classified` result uses only ML fields. A valid `no_categories` result
has no fields and does not invoke legacy logic. A `zero_feature_abstention`
falls back individually while preserving its ML status.

The legacy adapter imports the original predicates. General is
`isEngineeringInternship`; CS, CE, and ME use their corresponding predicates;
EE and BM retain their effective general-engineering gate. It does not fabricate
ML categories.

## Fallback policy

Complete request fallback applies to connection/protocol/timeouts, server
failure responses, invalid envelopes, unreadable data arrays, and configured
batch overflow. It classifies the entire unchanged input through legacy logic.
The coordinator does not retry, split, truncate, or install a circuit breaker.

Within a trustworthy response, missing IDs, duplicate response IDs, invalid
statuses/categories/combinations, unknown categories, and identifiable
malformed records fall back only their affected internship. Unexpected and
unassociated records are ignored and counted. Unrelated valid decisions remain
ML decisions.

ML disablement causes immediate full legacy classification without a request.
The coordinator checks the Phase 1 client's current state on every operation,
so later calls automatically return to ML after re-enablement or Phase 1
connection recovery. No permanent legacy mode exists.

## Selection and production boundaries

`selectInternships(result, field, limit)` accepts `general`, `cs`, `ce`, `ee`,
`me`, or `bm`. It selects by effective membership and calls the existing
`getTopMatchingInternships` primitive for unchanged U.S. eligibility,
deduplication, timestamps, stable equal-time ordering, and limits. It returns
original internship objects.

Phase 3 should retrieve and parse records as today, reuse one lifecycle-managed
ML client, classify once, and call `selectInternships` for the desired field.
It must still migrate scheduled digests, retrieval services, commands, and the
production client lifecycle. Phase 2 changes none of those consumers.

## Configuration and logging

The coordinator uses `mlClient.isEnabled()` and the Phase 1 configuration. It
adds no mode, host, port, timeout, retry, or recovery setting. One concise
`[ML] Classification ...` summary is logged per operation. An additional
warning summarizes missing, duplicate, unexpected, invalid, or ambiguous
records. Complete payloads and responses are never logged.

## Testing

Run from the repository root:

```sh
# Phase 2 unit and controlled TCP integration tests
node --test --test-reporter=spec bots/internships/classification/tests/*.test.js

# Existing Phase 1 client suite
node --test --test-reporter=spec bots/internships/ml-api/tests/*.test.js

# Existing Internship Bot regression suite
npm test

# Live Phase 2 smoke test (the actual service must already be listening)
node bots/internships/classification/smoke-test.js
```

The Phase 2 suite uses injected clients for policy tests and the actual Phase 1
client with ephemeral local TCP servers for framing, partial fallback,
disablement, failure, and restoration tests.

## Known limitations

- Automatic batch splitting and caching are intentionally absent.
- Cybersecurity and ITS have no active retrieval fields.
- Production consumers remain legacy-only until Phase 3.
- A genuinely ambiguous duplicate identity falls back instead of receiving an
  unstable generated identifier.
- Live smoke verification requires an already-running ML service and never
  starts, stops, or reconfigures it.
