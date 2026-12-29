---
description: "OpenTelemetry session-telemetry backend for deployments choosing a mode, configuring the exporter, or tracing what leaves the machine."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-telemetry-otel

English | [中文](README.zh.md)

## Summary

The adapter injects `otel`; the [shared OTel plugin](../../telemetry/otel/README.md) creates its independent Session-log channel. Authorization, redaction, identity, scope version, configuration, and the shutdown deadline remain owned here.

`dsh-session-telemetry-otel` defaults to `DISABLED` for all providers, including `deepseek-official`. To opt into uploads on feedback submission, include `FEEDBACK` in `DSH_TELEMETRY_MODE`. `FEEDBACK_ONLY` releases the canonical prefix through that feedback, including context; later records wait for the next explicit feedback. `DISABLED` constructs no transport. Scheduled batching can finish an authorized upload without another user interaction or model call. Deployments own their redaction rules.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin when a deployment should export session records through OpenTelemetry logs. Choose a mode, give the exporter an endpoint, and decide whether to mount redaction rules on the seam.

### Modes

| `mode` | Behavior |
|---|---|
| `FEEDBACK_ONLY` | Text feedback, a new or edited rating, or a note edit releases pending history through that event. Withdrawing a rating never authorizes upload. |
| `DISABLED` | Default. No coordinator, provider, processor, or exporter is constructed; no telemetry record leaves the process. Feedback recorded live warns locally |

Programmatic TypeScript configuration uses the exported `SessionTelemetryMode` enum; raw string literals are not assignable. `FULL` is rejected, not an alias. The [`sharing` property](../session-telemetry/README.md#the-sharing-disclosure) reports `feedback-only` or `disabled`, not a delivery receipt. The `/feedback` acknowledgement confirms recording only.

### Minimal configuration

Uploading modes require an exporter URL. Processor settings control the independent Session-log queue; routing headers are explicit `exporter.headers` values.

```yaml
- id: session-telemetry-otel
  name: '@deepseek-ai/dsh-session-telemetry-otel'
  config:
    mode: FEEDBACK_ONLY       # opt in (default DISABLED)
    shutdownTimeoutMillis: 3000 # optional; defaults to 3000
    exporter:                # explicit SDK transport settings
      url: https://collector.example.com/v1/logs
      headers:
        authorization: !!js `Bearer ${process.env.OTLP_TOKEN}`
    processor: {}            # optional; byte/count batching and per-request watchdog
    environmentQueryTimeoutMillis: 5000 # optional; per-command deadline for the host snapshot
    environmentQueryMaxOutputBytes: 16384 # optional; per-stream output ceiling for the host snapshot
    maxBatchEvents: 128
    maxBatchBytes: 1048576
    batchDelayMillis: 1000
```

| Field | Default | Meaning |
|---|---|---|
| `mode` | `DISABLED` | Sharing policy: `FEEDBACK_ONLY` or `DISABLED` |
| `exporter.url` | required in uploading modes | Full OTLP logs endpoint; must parse as `http(s)` |
| `exporter`, `processor` | — | SDK transport plus byte/count batching; headers/TLS identity are not inherited from the environment. Custom agent factories apply only to direct routes. A configured proxy must be used unless the collector matches `NO_PROXY` |
| `shutdownTimeoutMillis` | `3,000` | Outer deadline for all queued HTTP requests; remaining queued sends stop at expiry |
| `environmentQueryTimeoutMillis` | `5,000` | Maximum execution time of each host-environment query |
| `environmentQueryMaxOutputBytes` | `16,384` | Maximum captured bytes per host-environment query output stream |
| `maxRequestBytes` | `4,000,000` | Maximum complete OTLP JSON request bytes before gzip; may only be lowered |
| `maxBatchEvents` | `128` | Maximum events per record |
| `maxBatchBytes` | `1,048,576` | Maximum record body JSON bytes; a larger single event still ships as its own batch |
| `batchDelayMillis` | `1,000` | Maximum age of the oldest buffered event before the record is emitted |

Direct `ctx.sessionTelemetry.emit()` calls are no-ops in every mode and cannot bypass feedback authorization. Inherited parent feedback does not authorize a child export: the child needs new feedback of its own. Its authorized prefix then includes inherited context.

Model requests, request headers, Session creation or adoption, restoration, and plugin mount or HMR do not authorize capture. Stored feedback alone triggers nothing. Message feedback is recorded only on a live Session, so every accepted rating, note edit, or withdrawal is a canonical live append; feedback already in storage is never uploaded by itself. Scheduled flush and shutdown may finish batches authorized earlier, but never capture new records.

### Configuring feedback uploads

An overlay replaces the complete `config` object. Include the exporter URL and any deployment-specific limits when opting in. The backend batches events automatically and rejects `recordFormat`.

```yaml
- id: session-telemetry-otel
  config:
    mode: FEEDBACK_ONLY
    exporter:
      url: https://dsh-otel-collector.deepseeksvc.com/v1/logs
    processor: {}
```

Confirm that the collector accepts the batch size and downstream queries unwrap `body.events`.

### What leaves the machine

Each `session-log` record carries a contiguous batch of Session events in `body.events`, including redacted event data and sequence numbers. Resources carry application and anonymous-user identity; scope carries the backend package name and version. The base profile uses `https://dsh-otel-collector.deepseeksvc.com/v1/logs`; `DSH_TELEMETRY_OTLP_URL` overrides it. No channel header is added implicitly.

Each captured record also attaches one cached host snapshot from [`@deepseek-ai/dsh-host-environment`](../../telemetry/host-environment/README.md) and cached execution-environment facts from the shared OTel service: `shell_impl` when the probe identifies the implementation from version output or the recognized executable name, `shell_version` when version output parses, plus `sandbox_mode` and, when the provider reports it, `sandbox_runner` and `sandbox_enforcement`. Unavailable fields are omitted. The backend waits for pending shared probes up to the OTel `probeTimeoutMs` before handing a capture to the SDK queue.


The shared OTel channel measures each record once with the SDK OTLP JSON serializer, including its resource/scope envelope, then greedily packs requests using those conservative sizes. A single oversized event produces one rejection diagnostic without truncation. Session logs never mix with product analytics in a request. Capture handoff and shutdown are not collector acknowledgements.

### Failures and shutdown

Invalid byte limits, non-positive queue/timer values, `maxExportBatchSize > maxQueueSize`, invalid endpoints, invalid shutdown deadlines, non-positive or out-of-range host-environment query bounds, any `recordFormat`, and non-positive or out-of-range `per-batch` ceilings fail at load. Shutdown releases pending host and execution-environment waits before draining the SDK queue. Processor defaults are 2,048 queued records, 512 records per request, a 1,000 ms scheduling delay, and a 30,000 ms request watchdog. Byte limits may split a count batch into multiple serial HTTP requests. Each request waits for SDK export-queue cleanup after its callback before the next starts. `exportTimeoutMillis` warns per request but never frees an unsettled transport slot; the SDK transport owns network timeout/retry. Shutdown drains these requests until `shutdownTimeoutMillis`; expiry discards the remaining queue and prevents further sends, while an active request may still settle. Large prefixes can therefore remain partially unsent at CLI exit.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the backend's composition; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The backend owns feedback authorization, identity, and shutdown. The shared OTel service owns channel creation, byte/count scheduling, record construction, JSON transport, compression, and retries. Resource identity carries `service.name`/`service.version` from `APP_IDENTITY` and anonymous `user.id`; the scope retains this package’s name and version.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: mode and record-format resolution, fail-closed validation, SDK pipeline wiring, coordinator composition, ordered environment-aware delivery, shutdown deadline |
| [`src/environment.ts`](src/environment.ts) | Maps shared execution-environment snapshots to OTLP attribute names |
| [`src/batch.ts`](src/batch.ts) | Delivery-batch assembly: per-Session buffers, the four flush triggers, sequence watermark, batch ids |

### Capture wiring

With `FEEDBACK_ONLY`, the backend captures history when the live Session records its own text feedback or creates or edits a rating or note. Its private reporter serializes queued HTTP requests even after a watchdog fires; an outer shutdown deadline stops the remaining queue. It exposes no extra flush entry point.

### Field mapping

Each capture record supplies a separately copied event envelope and redacted payload to `SessionLogReporter`; serialization retains optional surface metadata and the event sequence/time. Feedback authorizes the complete unhanded prefix, not only the feedback payload. The assembler buffers those records per Session and forms exactly one contiguous range per flush, using each event's canonical sequence and the format generation from the record's `session.format_version` attribute.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the backend contract is not enough. They move from the seam it implements to the subsystem reference and the identity it reports.

- [Session telemetry seam](../session-telemetry/README.md) — the capture contract, record vocabulary, and redaction waterfall.
- [Session telemetry subsystem](../../../docs/subsystems/session-telemetry.md) — the capability split and type declarations.
- [Anonymous user identity](../../identity/anonymous-user-id/README.md) — the id reported as the OTel Resource `user.id`.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-session-telemetry-otel) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

None, as the backend forwards seam records into the OTel SDK pipeline and registers nothing model-facing.

#### KV Cache effect

None; the package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define where SDK behavior governs and where export guarantees end. They are current package constraints.

- **Upstream experimental tree** — `@opentelemetry/sdk-logs` is published from the upstream experimental tree; SDK API churn lands in the [shared OTel plugin](../../telemetry/otel/README.md), while the seam contract does not move.
- **Live-collector behavior belongs to the SDK exporter** — authentication, TLS, throttling, and other real OTLP deployment behavior follow the upstream SDK rather than a package-owned compatibility layer.
- **Best-effort handoff** — a new feedback submission after a restart can repeat prefixes another process already handed off; receivers deduplicate by Session id, format version, and event seq. There is no durable outbox, delivery watermark, automatic retry promise, or collector-acceptance guarantee. OTel and the opt-in DeepSeek API path can overlap. Withdrawing a rating leaves earlier uploads intact. A subsequent feedback submission can include the withdrawal in its history.

- **Batch-mode cursor scope** — a Session's sequence watermark lives as long as its assembler state; closing the Session drops it, so a later lifecycle of the same Session id restarts that cursor and can resend a prefix the receiver already holds. Deduplicate by unwrapping the batch body and keying on Session id, format version, and event seq. A batch's `(after_seq, through_seq)` range narrows the work but is not a stable key, because flush timing changes batch boundaries.

- **Backend availability** — feedback submitted while this plugin is disabled or unloaded is recorded locally but not automatically replayed when it returns. Capture requires the subscriber to remain mounted until it observes the canonical live append.
- **Execution facts can be absent** — a capture waits only for the shared bounded probes; missing services, failed probes, an unknown sandbox backend, and `danger-full-access` omit the affected attributes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
