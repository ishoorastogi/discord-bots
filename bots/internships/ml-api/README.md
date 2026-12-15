# Internship Bot ML API client

## Overview

This directory contains the production CommonJS TCP client for the existing ML
microservice. It sends generic `{ tag, data }` requests and provides an
internship-specific validation wrapper. It does not integrate ML results into
the production classification pipeline, map categories, retry failed requests,
or invoke the legacy classifier.

The client is independent of Discord, databases, internship ranking, and the
résumé backend. It can be constructed and tested without starting either bot.

## Architecture

```text
ml-api/
├── client.js                 persistent connection, queue, deadlines, recovery
├── config.js                 defaults and validated override loading
├── errors.js                 public structured error codes
├── index.js                  public CommonJS exports and factory
├── protocol.js               generic length-prefixed encoder/stream decoder
├── validation.js             envelopes and internship contract validation
├── smoke-test.js             optional live-service test
├── README.md
└── tests/
    ├── config-protocol.test.js
    └── client.integration.test.js
```

`protocol.js` and the connection logic know nothing about internship
categories. `validation.js` owns tag-specific internship rules. The client
reuses Node's `node:net`, buffers, timers, and test runner, plus the repository's
`shared/utils/logger.js`; it adds no dependencies or logging framework.

The separate résumé client in `../api/backendClient.js` is not imported and no
connection state is shared with it.

## Public API

Construct from the Internship Bot's loaded configuration:

```js
const { loadConfig } = require("../config");
const { createMLClient, ERROR_CODES } = require("./ml-api");

const config = loadConfig();
const mlClient = createMLClient(config.ml);
```

Or construct independently with defaults and environment overrides:

```js
const { createMLClient, loadMLConfig } = require("./ml-api");

const mlClient = createMLClient(loadMLConfig({}, process.env));
```

Generic requests return the complete successful response envelope:

```js
const response = await mlClient.request("internship", internships);
// { tag: "internship", success: true, data: [...] }
```

The wrapper validates the exact backend internship shape without modifying its
input and returns only the classification result array:

```js
const classifications = await mlClient.classifyInternships(internships);
// [{ id, status, categories }, ...]
```

Runtime and lifecycle methods are:

```js
mlClient.disable();       // rejects pending work and cancels recovery
mlClient.enable();        // permits later requests; connection remains lazy
mlClient.isEnabled();     // runtime enablement, not service availability
mlClient.getStatus();     // connection/recovery diagnostic snapshot
await mlClient.connectOrRecover({ restartRecovery: true }); // explicit observed transport recovery
await mlClient.shutdown(); // permanent cleanup; idempotent
```

`getStatus()` returns `enabled`, `state`, `connected`, `recovering`, recovery
stage/attempt, queued request count, and the last structured error code. States
are `disabled`, `disconnected`, `connecting`, `connected`, `recovering`,
`recovery_exhausted`, and `shut_down`.

`connectOrRecover()` performs one immediate transport attempt and then observes the
existing configured recovery cycle. It resolves with `connected`, `exhausted`, or
`cancelled` (disable/shutdown/restart); it does not submit a request or create another
retry scheduler. `restartRecovery` safely replaces an active manual cycle.

## Configuration

`bots/internships/config.js` loads the `ml` object from `config.json` through
`loadMLConfig`. Precedence is explicit constructor/factory overrides,
environment variables, the JSON `ml` object, then defaults.

| JSON setting | Environment override | Default |
| --- | --- | ---: |
| `ml.enabled` | `ML_API_ENABLED` | `true` |
| `ml.host` | `ML_API_HOST` | `127.0.0.1` |
| `ml.port` | `ML_API_PORT` | `8765` |
| `ml.requestTimeoutMs` | `ML_API_REQUEST_TIMEOUT_MS` | `15000` |
| `ml.fastRecoveryRetries` | `ML_API_FAST_RECOVERY_RETRIES` | `5` |
| `ml.fastRecoveryDelayMs` | `ML_API_FAST_RECOVERY_DELAY_MS` | `5000` |
| `ml.slowRecoveryRetries` | `ML_API_SLOW_RECOVERY_RETRIES` | `5` |
| `ml.slowRecoveryDelayMs` | `ML_API_SLOW_RECOVERY_DELAY_MS` | `30000` |
| `ml.maxFrameSize` | `ML_API_MAX_FRAME_SIZE` | `16777216` |
| `ml.maxBatchSize` | `ML_API_MAX_BATCH_SIZE` | `10000` |

Hosts must be nonempty and free of control-line characters; ports must be
1–65535. Timeouts are positive bounded integers. retry counts and delays are
nonnegative bounded integers. Frame and batch limits are positive integers.
The frame and batch defaults intentionally match the inspected server limits.

The request timeout is also the maximum duration of each individual recovery
connection attempt. A request's timeout is a total deadline covering queueing,
connection establishment, writing, partial responses, and processing wait.

## Protocol and verified server behavior

Requests and responses are UTF-8 JSON. Every message is a four-byte unsigned
big-endian payload byte count followed by that many payload bytes. The header
does not include itself. The decoder retains stream state across chunks,
handles fragmented/coalesced frames, and rejects zero-length, incomplete,
oversized, invalid-UTF-8, and malformed-JSON frames. A protocol failure closes
the unreliable connection so stale bytes cannot reach another caller.

The request envelope is exactly:

```json
{"tag":"internship","data":[]}
```

A successful response is:

```json
{"tag":"internship","success":true,"data":[{"id":"...","status":"classified","categories":["computer_engineering"]}]}
```

The read-only server review established the following:

- `ml/tcp/connection.py` loops over frames, so sequential requests on one
  connection are supported.
- Each connection processes one request at a time. The protocol has no request
  identifier, so this client serializes concurrent callers and associates the
  next valid response with the single in-flight request.
- `ml/config/settings.py` limits requests/responses to 16 MiB, batches to 10,000,
  connections to 32, and inference operations to one by default.
- `ml/routing/handlers/internship.py` accepts an array (including an empty one),
  requires exactly seven fields per record, and returns one ordered result per
  input. Validation errors reject the request envelope; valid records can
  return `classified`, `no_categories`, or `zero_feature_abstention`.
- `ml/routing/router.py` supports registered tags and structured error
  envelopes. No health-check or heartbeat tag exists.

The generic client does not assume future tags beyond their shared envelope.

## Connection lifecycle and recovery

Connection establishment is lazy. Before every queued request, the client
checks that its socket exists, is writable, and is not destroyed; otherwise it
performs one bounded TCP connection attempt. With no server health operation,
this pre-request availability check establishes only local TCP transport
viability. It does not prove that the model is loaded or that the connection
will remain available. The total request deadline covers subsequent failure.

One persistent socket is reused. Concurrent public calls remain concurrent to
their callers but are transmitted serially. A connection loss fails the
affected and queued requests promptly; it never resubmits them. Recovery then
runs independently:

1. Five attempts, each after a 5-second delay.
2. Five attempts, each after a 30-second delay.
3. Stop in `recovery_exhausted` after attempt ten.

The scheduled default wait is 175 seconds, excluding connection-attempt time.
Only one cycle and one timer can exist. New requests during recovery fail
without waiting for that schedule. A later request after exhaustion performs a
fresh direct attempt and may start a fresh recovery cycle. Success resets the
stage and attempt state. Disablement and shutdown cancel the timer, close the
socket, and settle all outstanding calls.

Recovery restores connectivity only. It never retries or replays the failed
classification request.

## Error handling and logging

All public operational failures are `MLClientError` instances with a stable
`code`, boolean `transient`, and optional `cause`/`details`.

| Code | Meaning |
| --- | --- |
| `ML_CLIENT_DISABLED` | runtime enablement is off |
| `ML_CLIENT_SHUT_DOWN` | client was permanently shut down |
| `ML_SERVICE_UNAVAILABLE` | request arrived during recovery |
| `ML_CONNECTION_FAILED` | bounded connection establishment failed |
| `ML_CONNECTION_LOST` | established connection failed |
| `ML_REQUEST_TIMEOUT` | total request deadline expired |
| `ML_INVALID_REQUEST` | local request/tag/internship validation failed |
| `ML_INVALID_FRAME` | invalid or incomplete length framing |
| `ML_FRAME_TOO_LARGE` | configured frame limit exceeded |
| `ML_MALFORMED_JSON` | response was not valid UTF-8 JSON |
| `ML_INVALID_RESPONSE` | malformed response envelope |
| `ML_INVALID_INTERNSHIP_RESPONSE` | invalid result count/id/status/categories |
| `ML_SERVER_ERROR` | server returned `success: false`; server code is in `details` |
| `ML_UNEXPECTED_RESPONSE` | wrong tag, duplicate, or unsolicited response |
| `ML_RECOVERY_EXHAUSTED` | all background attempts failed |

Connectivity/time-limit/exhaustion errors are transient. Server-reported
`REQUEST_TIMEOUT`, `INTERNAL_SERVICE_ERROR`, and `SERVER_CAPACITY` failures are
also transient but do not force reconnection; other server errors are permanent
by default. Invalid local input, protocol/contract failures, and
disabled/shutdown state are not transient. Phase 2 should use `error.code`,
`error.transient`, and `details.serverCode`, never parse messages.

Lifecycle and recovery events use the existing shared logger. Logs include
state, stage, attempt, and error type/message where useful; they never include
complete internship requests or response bodies. Production modules never set
an exit code or terminate the process.

## Adding a future request tag

No transport change is needed for an operation that uses `{ tag, data }` and
the generic successful envelope:

```js
const response = await mlClient.request("server_registered_tag", data);
```

If the tag has a stricter contract, add a validator/wrapper beside the
internship validation and call `request()` from it. Do not add framing logic or
connection state to the wrapper, and do not send a tag until the server has
actually registered it.

## Testing

From the repository root:

```sh
# ML unit and mock TCP integration suite
node --test --test-reporter=spec bots/internships/ml-api/tests/*.test.js

# Existing Internship Bot regression suite
npm test

# Broader existing Internship Bot suite (requires its external integrations)
npm run test:all

# Live microservice smoke test; the service must already be listening
node bots/internships/ml-api/smoke-test.js
```

The automated ML suite uses native ephemeral loopback servers and never needs
the real service. Failure-oriented cases are sent only to mocks. The live smoke
test reuses `test-scripts/test-data/internship.json`, prints classifications,
sets a nonzero exit status on failure, and always shuts down its client. Host,
port, enablement, and timeout may be overridden with the documented `ML_API_*`
environment variables.

## Phase 2 handoff

Phase 2 can consume the independent client without changing this transport:

```js
try {
  const classifications = await mlClient.classifyInternships(internships);
  // Phase 2 will consume these results by id.
} catch (error) {
  if (error.transient) {
    // Phase 2 may choose the existing classifier immediately.
  } else {
    // Invalid input/protocol/server policy requires separate handling.
  }
}
```

The caller does not wait for background recovery and must not assume the failed
batch was retried. Future calls can use ML again after recovery succeeds. Phase
2 still needs classification coordination, category policy, result consumption,
and fallback integration; none of those are implemented here.
