# 产品埋点

[English](product-telemetry.md) | 中文

[产品埋点插件](../../packages/host/product-telemetry-otel/README.zh.md) 通过 OTLP/HTTP 发送明确选定的分析事件。`productTelemetry` 服务仅负责提交；产品消费方决定事件发生时机与获准采集的字段。导出器不自动采集 Session 数据或标识。[产品埋点消费方](../../packages/client/product-analytics/README.zh.md)在桌面端和 Web 上报交互事件和实时会话压缩事件，补充主机环境和可用的登录身份。桌面端还会产生原生交互事件。

`ProductTelemetryRecord` 要求事件名称、字符串 body 和 Unix 毫秒时间戳。属性接受字符串、数字、布尔标量，以及这些值组成的单层对象（`ProductTelemetryScalar`）。可选的严重程度使用 OTel 严重程度数字，默认为 INFO。记录入队时填写观测时间。

入队同步完成，不代表送达确认。SDK 负责批量发送与重试；发送失败会产生本地诊断。配置、退出和丢失限制见包 README。

## 记录类型

```ts type-equiv
/** Scalar values accepted in product attributes. */
type ProductTelemetryScalar = OTelEventScalar
```

```ts type-equiv
/** Caller-selected ordinary analytics record. */
type ProductTelemetryRecord = OTelEventRecord
```

Source: [`packages/host/product-telemetry-otel/src/index.ts`](../../packages/host/product-telemetry-otel/src/index.ts)

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxproductanalytics--productanalytics"></a>

### `ctx.productAnalytics` — `ProductAnalytics`

Permanently disabled product analytics service shell; never reads identity, host facts, or emits telemetry.

```ts cordis-catalog
/**
 * Read the collection policy; always returns `false` because product analytics are permanently disabled.
 * @returns always `false`.
 */
@Remote enabled(): boolean

/**
 * Stream the disabled collection policy (`false`) until cancellation or service disposal.
 * @param signal - subscriber lifetime.
 * @returns single `false` policy value until abort or disposal.
 */
@Remote({ mode: 'stream' }) async *watchPolicy(signal: AbortSignal): AsyncIterable<boolean>

/**
 * Permanent no-op; discards all product events without inspecting identity, host facts, or telemetry sinks.
 * @param _event - discarded event.
 * @returns immediate fulfillment.
 */
@Remote async report(_event: ProductEvent): Promise<void>
```

Source: [`packages/client/product-analytics/src/index.ts`](../../packages/client/product-analytics/src/index.ts)

<a id="ctxproducttelemetry--producttelemetry"></a>

### `ctx.productTelemetry` — `ProductTelemetry`

Permanently disabled Host analytics sender shell; never constructs an OTLP exporter or sends events.

```ts cordis-catalog
/**
 * Permanent no-op; discards all product telemetry records without opening any OTLP exporter.
 * @param _record - discarded record.
 */
emit(_record: ProductTelemetryRecord): void
```

Source: [`packages/host/product-telemetry-otel/src/index.ts`](../../packages/host/product-telemetry-otel/src/index.ts)
<!-- END GENERATED cordis-surface -->
