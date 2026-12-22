#!/usr/bin/env node
/**
 * Sends sample lag telemetry to the stack in the same form as browsers:
 *
 * - The OpenTelemetry JS SDK exports OTLP/HTTP JSON to Alloy.
 * - Metrics have cumulative temporality and exponential histograms.
 * - Each simulated page load is one SDK instance (a MeterProvider and a
 *   LoggerProvider) with its own random service.instance.id.
 * - Every metric of the lag catalog gets realistic values with permitted
 *   attribute values only.
 * - The lag events are log records with an event name. Each one has
 *   lag.page_view.id and session.id attributes, as otel-ts sends them.
 * - The worker sends hang reports in the exact JSON shape of the library's
 *   encodeOtlpLogs, with fetch(..., { keepalive: true }) and a page Origin.
 * - The spans go through a TracerProvider with the same resource, as
 *   createOtelSpanSink sends them: one trace for each page view. The root
 *   span lag.page_view ends at the first hide of the view. The hangs, the
 *   stalls, the long animation frames, the long callbacks and the hidden and
 *   frozen periods are spans in it, with their real start and end. The
 *   lag.page_view.start event has the trace ID and the span ID of the view.
 * - The pages with the add-on @mark1russell7/lag/async-context also send
 *   long callbacks: the metric, the event and the span lag.long_callback.
 * - An abandoned hang is in the trace of the page that hung, with a link to
 *   the view of the page that reported it.
 *
 * Usage:
 *   node scripts/send-sample-data.ts [--endpoint http://localhost:4318]
 *     [--duration 180] [--interval 15] [--pages 6] [--seed 1]
 *     [--summary sample-summary.json]
 *
 * --duration is the run time in seconds. --interval is the metric export
 * interval in seconds. --summary writes the instance IDs, the trace IDs and
 * the counts to a file for `scripts/verify-pipeline.ts --summary`.
 */

import { parseArgs } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import * as api from "@opentelemetry/api";
import { AggregationType, InstrumentType, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { AggregationTemporalityPreference, OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { Resource } from "@opentelemetry/resources";
import { mulberry32 } from "@mark1russell7/rigor-generators";
import { M, METRICS, S, VITAL_THRESHOLDS } from "./lib/lag-catalog.ts";
import type { SpanDef } from "./lib/lag-catalog.ts";

/** A value of an attribute of a log record or a span. */
type AttributeValue = string | number | boolean;
/** The attributes of an event, a log record or the resource of a worker report. */
type Attributes = Readonly<Record<string, AttributeValue>>;
/** The attributes of one measurement. An undefined value is not a permitted value. */
type MetricAttributes = Readonly<Record<string, string | undefined>>;
/** The key of a metric of the lag catalog. */
type MetricKey = keyof typeof M;
/** The name of a web vital. */
type VitalName = keyof typeof VITAL_THRESHOLDS;
/** The values of the vitals that a page view knows now. */
type VitalValues = Partial<Record<VitalName, number>>;

const { values : args } = parseArgs({
    options : {
        endpoint : { type : "string", default : "http://localhost:4318" },
        duration : { type : "string", default : "180" },
        interval : { type : "string", default : "15" },
        pages : { type : "string", default : "6" },
        seed : { type : "string", default : "1" },
        summary : { type : "string" },
    },
});

const ENDPOINT = args.endpoint.replace(/\/$/, "");
const DURATION_S = Number(args.duration);
const EXPORT_INTERVAL_MS = Number(args.interval) * 1000;
/** The origin of a page on a dev server. The worker reports send it, as a browser does. */
const PAGE_ORIGIN = "http://localhost:5173";

// ---------------------------------------------------------------------------
// Random numbers (seeded, so that runs are reproducible; mulberry32 of rigor-generators)
// ---------------------------------------------------------------------------

const rnd = mulberry32(Number(args.seed));
const uniform = (a: number, b: number): number => a + (b - a) * rnd();
const chance = (p: number): boolean => rnd() < p;
/** The item of a list at an index. It throws when the list has no such item. */
function at<T>(values: readonly T[], index: number): T {
    const value = values[index];
    if (value === undefined) throw new Error(`No item at index ${index} of a list of ${values.length}`);
    return value;
}
const pick = <T>(values: readonly T[]): T => at(values, Math.floor(rnd() * values.length));
function gauss(): number {
    const u = 1 - rnd();
    const v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
/** A log-normal value with this median. A larger sigma gives a longer tail. */
const lognormal = (median: number, sigma: number): number => median * Math.exp(sigma * gauss());
/** Rounds to a multiple of `step`, without binary-fraction noise for steps below 1. */
const round = (value: number, step: number): number => step >= 1 ? Math.round(value / step) * step : Math.round(value / step) / Math.round(1 / step);

// ---------------------------------------------------------------------------
// The worker path: the exact JSON shape of encodeOtlpLogs (lag otlp-json.ts)
// ---------------------------------------------------------------------------

function encodeValue(value: AttributeValue): { stringValue : string } | { boolValue : boolean } | { intValue : string } | { doubleValue : number } {
    if (typeof value === "string") return { stringValue : value };
    if (typeof value === "boolean") return { boolValue : value };
    return Number.isInteger(value) ? { intValue : String(value) } : { doubleValue : value };
}

function encodeAttributes(attributes: Attributes): { key : string; value : ReturnType<typeof encodeValue> }[] {
    return Object.entries(attributes).map(([key, value]) => ({ key, value : encodeValue(value) }));
}

function millisToUnixNanoString(timeMs: number): string {
    const wholeMs = Math.floor(timeMs);
    const micros = Math.round((timeMs - wholeMs) * 1_000);
    return (BigInt(wholeMs) * 1_000_000n + BigInt(micros) * 1_000n).toString();
}

/** One log record of the worker path, before its encoding. */
interface WorkerLogRecord {
    readonly timeMs : number;
    readonly eventName : string;
    readonly severityNumber : number;
    readonly severityText : string;
    readonly body : string;
    readonly attributes : Attributes;
}

function encodeOtlpLogs(resource: Attributes, scopeName: string, records: readonly WorkerLogRecord[]): string {
    return JSON.stringify({
        resourceLogs : [{
            resource : { attributes : encodeAttributes(resource) },
            scopeLogs : [{
                scope : { name : scopeName },
                logRecords : records.map(r => ({
                    timeUnixNano : millisToUnixNanoString(r.timeMs),
                    observedTimeUnixNano : millisToUnixNanoString(r.timeMs),
                    eventName : r.eventName,
                    severityNumber : r.severityNumber,
                    severityText : r.severityText,
                    body : { stringValue : r.body },
                    attributes : encodeAttributes(r.attributes),
                })),
            }],
        }],
    });
}

// ---------------------------------------------------------------------------
// Spans: the form of createOtelSpanSink (lag otel-span-adapter.ts)
// ---------------------------------------------------------------------------

/** As otel-ts: each span gets session.id when it starts. The resource does not have it. */
function sessionSpanProcessor(sessionId: string): SpanProcessor {
    return {
        onStart(span: Span): void {
            if (span.attributes["session.id"] === undefined) span.setAttribute("session.id", sessionId);
        },
        onEnd(): void {},
        forceFlush : () => Promise.resolve(),
        shutdown : () => Promise.resolve(),
    };
}

/** As otel-ts: a batch span processor with the default delay, and OTLP/HTTP JSON to /v1/traces. */
function createTracerProvider(resource: Resource, sessionId: string): TracerProvider {
    return new TracerProvider({
        resource,
        spanProcessors : [
            sessionSpanProcessor(sessionId),
            new BatchSpanProcessor({ exporter : new OTLPTraceExporter({ url : `${ENDPOINT}/v1/traces` }) }),
        ],
    });
}

/**
 * The attributes of a span must be in the span catalog. With `complete`, each
 * attribute that is not optional must also be there.
 */
function checkSpanAttributes(definition: SpanDef, attributes: api.Attributes, complete = true): void {
    const permitted = (key: string): boolean => definition.attributes.some(a => a.endsWith("*") ? key.startsWith(a.slice(0, -1)) : a === key);
    for (const key of Object.keys(attributes)) {
        if (!permitted(key)) throw new Error(`span ${definition.name}: attribute ${key} is not in the catalog`);
    }
    if (!complete) return;
    for (const key of definition.attributes) {
        if (!key.endsWith("*") && !(definition.optional ?? []).includes(key) && !(key in attributes)) {
            throw new Error(`span ${definition.name}: attribute ${key} is missing`);
        }
    }
}

/** The identity of a span: the trace ID and the span ID. */
interface SpanIdentity {
    readonly traceId : string;
    readonly spanId : string;
}

/** The options of a span. The times are Unix milliseconds. */
interface SpanOptions {
    readonly startTime : number;
    readonly endTime? : number;
    readonly attributes? : api.Attributes;
    readonly parent? : SpanIdentity;
    readonly links? : readonly SpanIdentity[];
}

/** A span that stays open until `end()`. */
interface OpenSpan {
    readonly identity : SpanIdentity;
    readonly ended : boolean;
    setAttributes(attributes: api.Attributes): void;
    end(endTime?: number): void;
}

/** The span sink of the sample pages. */
interface SpanSink {
    start(definition: SpanDef, options: SpanOptions): OpenSpan;
    record(definition: SpanDef, options: SpanOptions): void;
}

/**
 * As createOtelSpanSink: each span has the start and the end of its period,
 * in Unix milliseconds. The parent is the root context, or a remote span
 * context with the identity of `options.parent`. Thus a span can be in the
 * trace of another page. A link refers to a span of another trace.
 */
function createSpanSink(tracer: api.Tracer): SpanSink {
    const contextOf = (identity: SpanIdentity): api.SpanContext => ({ traceId : identity.traceId, spanId : identity.spanId, traceFlags : api.TraceFlags.SAMPLED, isRemote : true });
    const startSpan = (definition: SpanDef, options: SpanOptions): api.Span => {
        checkSpanAttributes(definition, options.attributes ?? {});
        counts.spans[definition.name] = (counts.spans[definition.name] ?? 0) + 1;
        const parent = options.parent ? api.trace.setSpanContext(api.ROOT_CONTEXT, contextOf(options.parent)) : api.ROOT_CONTEXT;
        const links = (options.links ?? []).map(identity => ({ context : contextOf(identity) }));
        return tracer.startSpan(definition.name, {
            startTime : options.startTime,
            ...(options.attributes ? { attributes : options.attributes } : {}),
            ...(links.length > 0 ? { links } : {}),
        }, parent);
    };
    return {
        /** A span that stays open until `end()`, for example a page view. */
        start(definition: SpanDef, options: SpanOptions): OpenSpan {
            const span = startSpan(definition, options);
            const { traceId, spanId } = span.spanContext();
            let ended = false;
            return {
                identity : { traceId, spanId },
                get ended() { return ended; },
                setAttributes(attributes: api.Attributes): void {
                    if (ended) return;
                    checkSpanAttributes(definition, attributes, false);
                    span.setAttributes(attributes);
                },
                end(endTime?: number): void {
                    if (ended) return;
                    ended = true;
                    span.end(endTime);
                },
            };
        },
        /** A span that ended already, for example a hang. */
        record(definition: SpanDef, options: SpanOptions): void {
            startSpan(definition, options).end(options.endTime);
        },
    };
}

/** The resource of a page load: the same for the metrics, the logs and the spans. */
function resourceOf(profile: Profile, instanceId: string): Resource {
    return resourceFromAttributes({
        "service.name" : profile.service,
        "service.version" : profile.version,
        "service.instance.id" : instanceId,
        "deployment.environment.name" : "development",
        "browser.platform" : profile.platform,
        "browser.mobile" : profile.mobile,
    });
}

/** The timeline of the page that hung, in milliseconds before the report of its hang. */
const HUNG_PAGE = { viewStart : 60_000, hidden : 56_000, visible : 52_000, hangStart : 46_000 };

/**
 * The trace of a page that hung: an earlier page of the origin. The page ran
 * before the sample, thus the sample has only its trace, not its metrics or
 * its events. The span of its view ended when the page became hidden, and
 * the page sent it then. Later the page hung and closed during the hang.
 * Its journal record became stale 30 s after the last write of its worker.
 * The function gives the record of the hang journal: the page ID, the start
 * of the hang and the identity of the span of the view.
 */
async function sendHungPageTrace(profile: Profile, durationMs: number) {
    const now = Date.now();
    if (HUNG_PAGE.hangStart - durationMs < 30_000) throw new Error("The journal record of the hung page is not stale at the report");
    const instanceId = randomUUID();
    const provider = createTracerProvider(resourceOf(profile, instanceId), randomUUID());
    const spans = createSpanSink(provider.getTracer("@mark1russell7/lag"));
    const viewId = randomUUID();
    const view = spans.start(S.pageView, {
        startTime : now - HUNG_PAGE.viewStart,
        attributes : { "lag.page_view.id" : viewId, navigation_type : "navigate", "lag.page_view.url" : "https://shop.example/products/9" },
    });
    view.setAttributes({ "lag.web_vital.ttfb" : 640, "lag.web_vital.fcp" : 1_920, "lag.web_vital.lcp" : 3_100, "lag.web_vital.cls" : 0.04 });
    view.end(now - HUNG_PAGE.hidden);
    spans.record(S.hidden, { startTime : now - HUNG_PAGE.hidden, endTime : now - HUNG_PAGE.visible, attributes : { trigger : "visibilitychange" }, parent : view.identity });
    await provider.shutdown();
    return {
        // As createRandomId of the library: 32 hexadecimal digits
        pageId : randomBytes(16).toString("hex"),
        instanceId,
        viewId,
        viewSpan : view.identity,
        hangStartedAt : now - HUNG_PAGE.hangStart,
    };
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/** The script of a long animation frame: its invoker, the kind of the invoker and the URL. */
interface ScriptSample {
    readonly invoker : string;
    readonly invokerType : string;
    readonly url : string;
}

const SCRIPTS: readonly ScriptSample[] = [
    { invoker : "IMG#hero.onload", invokerType : "event-listener", url : "https://shop.example/assets/app.js" },
    { invoker : "TimerHandler:setTimeout", invokerType : "user-callback", url : "https://cdn.example/analytics.js" },
    { invoker : "Response.json.then", invokerType : "resolve-promise", url : "https://shop.example/assets/vendor.js" },
    { invoker : "https://shop.example/assets/app.js", invokerType : "classic-script", url : "https://shop.example/assets/app.js" },
    { invoker : "BUTTON#buy.onclick", invokerType : "event-listener", url : "https://shop.example/assets/checkout.js" },
];

const PRESSURE_STATES = ["nominal", "fair", "serious", "critical"];

/**
 * The long callbacks of the add-on @mark1russell7/lag/async-context: the
 * function, the source (the API that started it), its source kind and the
 * operation of its context. A callback without an operation started outside
 * an operation of the app.
 */
interface LongCallbackSample {
    readonly name : string;
    readonly source : string;
    readonly kind : string;
    readonly operation? : string;
    readonly medianMs : number;
}

const LONG_CALLBACKS: readonly LongCallbackSample[] = [
    { name : "renderSummary", source : "await", kind : "await", operation : "checkout", medianMs : 120 },
    { name : "onBuyClick", source : "addEventListener:click", kind : "event", operation : "checkout", medianMs : 90 },
    { name : "parseCatalog", source : "Promise.then", kind : "promise", operation : "load products", medianMs : 140 },
    { name : "layoutGrid", source : "requestAnimationFrame", kind : "frame", operation : "load products", medianMs : 70 },
    { name : "trackImpressions", source : "setTimeout", kind : "timer", medianMs : 60 },
    { name : "(anonymous)", source : "MutationObserver", kind : "observer", medianMs : 55 },
];

/**
 * The line of an event, as formatEventLine of the lag library: the name, and
 * the attributes as sorted key=value pairs. A value goes into JSON quotes when
 * it is empty or has a space, a quote or "=".
 */
function formatEventLine(name: string, attributes: Attributes): string {
    const value = (v: AttributeValue | undefined): string => {
        const text = String(v);
        return text === "" || /[\s="]/.test(text) ? JSON.stringify(text) : text;
    };
    return [name, ...Object.keys(attributes).sort().map(key => `${key}=${value(attributes[key])}`)].join(" ");
}
type Feature = "loaf" | "eventTiming" | "memory" | "pressure" | "liveness" | "idle" | "longCallbacks";

const ALL_FEATURES: readonly Feature[] = ["loaf", "eventTiming", "memory", "pressure", "liveness", "idle", "longCallbacks"];

/** The profile of one simulated page load. Times with the suffix S are seconds after the start of the run. */
interface Profile {
    readonly service : string;
    readonly version : string;
    readonly platform : string;
    readonly mobile : boolean;
    readonly navigation : string;
    readonly startS : number;
    readonly lifeS : number;
    readonly timerMs : number;
    readonly resolutionMs : number;
    readonly memorySource : "modern" | "legacy" | undefined;
    readonly features : readonly Feature[];
    readonly thermals? : boolean;
    /** The seconds of the hide and of the return to the page. */
    readonly hidden? : readonly [number, number];
    /** The seconds of the freeze and of the restore from the back/forward cache. */
    readonly bfcache? : readonly [number, number];
    /** The seconds of the blur and of the focus. */
    readonly blur? : readonly [number, number];
    /** The seconds of the hide, the freeze, the resume and the show. */
    readonly frozen? : readonly [number, number, number, number];
    readonly softNavigationAtS? : number;
    readonly hang? : { readonly atS : number; readonly durationMs : number };
    readonly abandonedHang? : { readonly durationMs : number };
    readonly clockJump? : {
        readonly atS : number;
        readonly direction : "forward" | "backward";
        readonly kind : "suspend" | "step";
        readonly magnitudeMs : number;
    };
    readonly report? : { readonly atS : number; readonly type : "intervention" | "deprecation" };
}

/**
 * One profile for each simulated page load. The profiles together use every
 * navigation type and every attribute value that a real browser produces.
 */
const PROFILES: readonly Profile[] = [
    {
        // The suspend (92 s to 100 s) is in the view from the back/forward cache, which starts at 90 s.
        service : "lag-sample-shop", version : "1.5.0", platform : "Windows", mobile : false,
        navigation : "navigate", startS : 0, lifeS : Infinity, timerMs : 1.0, resolutionMs : 0.005,
        memorySource : "modern", features : ALL_FEATURES,
        hidden : [40, 55], bfcache : [80, 90], clockJump : { atS : 100, direction : "forward", kind : "suspend", magnitudeMs : 8_000 },
        report : { atS : 12, type : "intervention" },
    },
    {
        service : "lag-sample-shop", version : "1.5.0", platform : "macOS", mobile : false,
        navigation : "reload", startS : 6, lifeS : Infinity, timerMs : 1.0, resolutionMs : 0.1,
        memorySource : "modern", features : ["loaf", "eventTiming", "memory", "pressure", "idle"],
        softNavigationAtS : 70, hang : { atS : 48, durationMs : 7_200 },
        clockJump : { atS : 35, direction : "backward", kind : "step", magnitudeMs : 1_200 },
        blur : [20, 26],
    },
    {
        service : "lag-sample-shop", version : "1.4.2", platform : "Android", mobile : true,
        navigation : "back-forward", startS : 12, lifeS : Infinity, timerMs : 4.0, resolutionMs : 0.1,
        memorySource : "modern", features : ["loaf", "eventTiming", "memory", "pressure", "idle", "longCallbacks"], thermals : true,
        frozen : [58, 60, 70, 72], abandonedHang : { durationMs : 12_400 },
        clockJump : { atS : 45, direction : "forward", kind : "step", magnitudeMs : 850 },
        report : { atS : 14, type : "deprecation" },
    },
    {
        // Leaves after 20 s: fewer than two export intervals.
        service : "lag-sample-shop", version : "1.5.0", platform : "Windows", mobile : false,
        navigation : "navigate", startS : 18, lifeS : 20, timerMs : 15.6, resolutionMs : 0.1,
        memorySource : "modern", features : ["loaf", "eventTiming", "memory", "pressure", "idle"],
    },
    {
        service : "lag-sample-docs", version : "0.9.0", platform : "Linux", mobile : false,
        navigation : "prerender", startS : 3, lifeS : Infinity, timerMs : 1.0, resolutionMs : 1,
        memorySource : "legacy", features : ["eventTiming", "memory", "idle"],
        blur : [20, 25], report : { atS : 20, type : "deprecation" },
    },
    {
        // Safari: no LoAF, Event Timing, memory, Compute Pressure or idle callbacks. The add-on of the long callbacks operates.
        service : "lag-sample-docs", version : "0.9.0", platform : "iOS", mobile : true,
        navigation : "restore", startS : 24, lifeS : Infinity, timerMs : 1.0, resolutionMs : 1,
        memorySource : undefined, features : ["longCallbacks"], hidden : [60, 64],
    },
];

/** The counts of the run, by name. */
interface Counts {
    readonly metrics : Record<string, number>;
    readonly attributeSets : Record<string, number>;
    readonly events : Record<string, number>;
    readonly spans : Record<string, number>;
    appLogs : number;
}

/** The result of one POST of a worker hang report. */
interface WorkerReport {
    readonly phase : string;
    readonly pageViewId : string;
    readonly workerInstanceId : string;
    status? : number;
    allowOrigin? : string | null;
    response? : string;
    error? : string;
}

/** An abandoned hang: the page that hung, and the page that reported it. */
interface AbandonedHang {
    readonly pageId : string;
    readonly instanceId : string;
    readonly viewId : string;
    readonly traceId : string;
    readonly spanId : string;
    readonly durationMs : number;
    readonly spans : Record<string, number>;
    readonly reporter : { readonly index : number; readonly instanceId : string; readonly viewId : string; readonly traceId : string; readonly spanId : string };
}

const counts: Counts = { metrics : {}, attributeSets : {}, events : {}, spans : {}, appLogs : 0 };
const workerReports: WorkerReport[] = [];
/** The abandoned hangs, each one in the trace of the page that hung. */
const abandonedHangs: AbandonedHang[] = [];

function checkAttributes(definition: { readonly name : string; readonly attributes : Readonly<Record<string, readonly string[]>> }, attributes: MetricAttributes): void {
    const keys = Object.keys(definition.attributes);
    for (const key of keys) {
        if (!(key in attributes)) throw new Error(`${definition.name}: attribute ${key} is missing`);
        const value = attributes[key];
        if (value === undefined || !(definition.attributes[key] ?? []).includes(value)) {
            throw new Error(`${definition.name}: ${key}="${value}" is not a permitted value`);
        }
    }
    for (const key of Object.keys(attributes)) {
        if (!keys.includes(key)) throw new Error(`${definition.name}: attribute ${key} is not in the catalog`);
    }
}

/** The state of the lifecycle of a page. */
type PageState = "active" | "passive" | "hidden" | "frozen" | "terminated";

/** One page view. Its span is the root of its trace. */
interface View {
    readonly id : string;
    readonly navigationType : string;
    readonly url : string;
    readonly startT : number;
    inp : number;
    cls : number;
    reported : boolean;
    /** The last value of each vital that the page sent as an event. */
    readonly last : VitalValues;
    /** The number of spans in the span of the view, by name. */
    readonly spans : Record<string, number>;
    readonly span : OpenSpan;
    ttfb? : number;
    fcp? : number;
    lcp? : number;
}

/** The metric of each vital. */
const VITAL_METRICS: Readonly<Record<VitalName, MetricKey>> = {
    inp : "vitalInp", cls : "vitalCls", lcp : "vitalLcp", fcp : "vitalFcp", ttfb : "vitalTtfb",
};

class Page {
    readonly profile : Profile;
    readonly index : number;
    readonly instanceId : string;
    readonly workerInstanceId : string;
    readonly sessionId : string;
    t : number;
    state : PageState;
    blocked : boolean;
    readonly views : View[];
    /** The span of the hidden or frozen period in which the page is. */
    period : OpenSpan | undefined;
    readonly meterProvider : MeterProvider;
    readonly instruments : Record<string, api.Histogram | api.Counter>;
    readonly loggerProvider : LoggerProvider;
    readonly logger : ReturnType<LoggerProvider["getLogger"]>;
    readonly tracerProvider : TracerProvider;
    readonly spans : SpanSink;
    pressureStates : Record<string, string> | undefined;

    constructor(profile: Profile, index: number) {
        this.profile = profile;
        this.index = index;
        this.instanceId = randomUUID();
        this.workerInstanceId = randomUUID();
        this.sessionId = randomUUID();
        this.t = 0;
        this.state = "active";
        this.blocked = false;
        this.views = [];
        this.period = undefined;

        const resource = resourceOf(profile, this.instanceId);

        // As otel-ts with histogramAggregation: "exponential": the exporter's
        // aggregation preference, not a View.
        const exporter = new OTLPMetricExporter({
            url : `${ENDPOINT}/v1/metrics`,
            temporalityPreference : AggregationTemporalityPreference.CUMULATIVE,
            aggregationPreference : (type: InstrumentType) => type === InstrumentType.HISTOGRAM
                ? { type : AggregationType.EXPONENTIAL_HISTOGRAM }
                : { type : AggregationType.DEFAULT },
        });
        this.meterProvider = new MeterProvider({
            resource,
            readers : [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis : EXPORT_INTERVAL_MS })],
        });
        const meter = this.meterProvider.getMeter("@mark1russell7/lag");
        this.instruments = {};
        for (const definition of METRICS) {
            const options = { unit : definition.unit };
            this.instruments[definition.key] = definition.kind === "histogram"
                ? meter.createHistogram(definition.name, options)
                : meter.createCounter(definition.name, options);
        }

        this.loggerProvider = new LoggerProvider({
            resource,
            processors : [new BatchLogRecordProcessor({ exporter : new OTLPLogExporter({ url : `${ENDPOINT}/v1/logs` }), scheduledDelayMillis : 1000 })],
        });
        this.logger = this.loggerProvider.getLogger("@mark1russell7/lag");

        // As the setup of the library: createOtelSpanSink(api.trace.getTracer("@mark1russell7/lag"), api)
        this.tracerProvider = createTracerProvider(resource, this.sessionId);
        this.spans = createSpanSink(this.tracerProvider.getTracer("@mark1russell7/lag"));

        // The first page view: its span and its lag.page_view.start event need the providers
        this.newView(profile.navigation);
    }

    has(feature: Feature): boolean {
        return this.profile.features.includes(feature);
    }

    get view(): View {
        return at(this.views, this.views.length - 1);
    }

    newView(navigationType: string): void {
        const host = this.profile.service === "lag-sample-docs" ? "docs.example" : "shop.example";
        const path = navigationType === "soft-navigation" ? "/cart" : `/products/${10 + this.index}`;
        const previous = this.views.length > 0 ? this.view : undefined;
        const startedAt = Date.now();
        // As the page-view spans: the span of the previous view ends at the latest at the start of this view
        if (previous) this.endViewSpan(previous, startedAt);
        const id = randomUUID();
        const url = `https://${host}${path}`;
        // One trace for each view: the span of the view is the root
        const span = this.spans.start(S.pageView, {
            startTime : startedAt,
            attributes : { "lag.page_view.id" : id, navigation_type : navigationType, "lag.page_view.url" : url },
        });
        const view: View = {
            id,
            navigationType,
            url,
            startT : this.t,
            inp : 0,
            cls : 0,
            reported : false,
            last : {},
            spans : {},
            span,
        };
        this.views.push(view);
        // As the library: one event at the start of each page view, with the identity of the sampled span of the view
        this.emit("lag.page_view.start", {
            navigation_type : navigationType,
            "lag.page_view.url" : view.url,
            ...(previous ? { "lag.page_view.previous_id" : previous.id } : {}),
            "lag.page_view.trace_id" : view.span.identity.traceId,
            "lag.page_view.span_id" : view.span.identity.spanId,
        }, startedAt);
    }

    /**
     * As the page-view spans: the span of a view ends one time, when the page
     * is hidden for the first time in the view, or at the end of the view. It
     * gets the values of the vitals at that time.
     */
    endViewSpan(view: View, time: number): void {
        if (view.span.ended) return;
        const values = this.vitalValues(view);
        view.span.setAttributes(Object.fromEntries(Object.entries(values).map(([name, value]) => [`lag.web_vital.${name}`, value])));
        view.span.end(time);
    }

    /**
     * A span in the span of the current view. The parent is the view, also
     * after the end of the span of the view. `endTime` records a span that
     * ended already; without it, the span stays open.
     */
    childSpan(definition: SpanDef, startTime: number, attributes: api.Attributes, endTime?: number): OpenSpan | undefined {
        const view = this.view;
        view.spans[definition.name] = (view.spans[definition.name] ?? 0) + 1;
        const options = { startTime, attributes, parent : view.span.identity };
        if (endTime === undefined) return this.spans.start(definition, options);
        this.spans.record(definition, { ...options, endTime });
        return undefined;
    }

    record(key: MetricKey, value: number, attributes: MetricAttributes = {}): void {
        const definition = M[key];
        checkAttributes(definition, attributes);
        const instrument = this.instruments[key];
        if (instrument === undefined) throw new Error(`${definition.name}: no instrument`);
        if (definition.kind === "histogram") (instrument as api.Histogram).record(value, attributes);
        else (instrument as api.Counter).add(value, attributes);
        counts.metrics[definition.name] = (counts.metrics[definition.name] ?? 0) + 1;
        const set = `${definition.name}${JSON.stringify(attributes)}`;
        counts.attributeSets[set] = (counts.attributeSets[set] ?? 0) + 1;
    }

    /**
     * As createOtelEventSink: eventName, severity INFO, the line of the event
     * as the body, and the time of the occurrence as the time of the record
     * (`timeMs`, the start of an event with a duration). Without it, the
     * record gets the time of the call. The body makes the lines of one
     * millisecond different: Loki drops an entry with the time and the line
     * of the previous entry of its stream.
     */
    emit(name: string, attributes: Attributes, timeMs?: number): void {
        const all = { ...attributes, "lag.page_view.id" : this.view.id, "session.id" : this.sessionId };
        this.logger.emit({
            eventName : name,
            severityText : "INFO",
            severityNumber : 9,
            body : formatEventLine(name, all),
            attributes : all,
            ...(timeMs === undefined ? {} : { timestamp : timeMs }),
        });
        counts.events[name] = (counts.events[name] ?? 0) + 1;
    }

    /** As createOtelLoggerAdapter: a plain log record without an event name. */
    log(level: string, severityNumber: number, message: string, attributes: Attributes): void {
        this.logger.emit({ severityText : level, severityNumber, body : message, attributes : { ...attributes, "session.id" : this.sessionId } });
        counts.appLogs++;
    }

    transition(to: PageState, trigger: string): void {
        this.record("lifecycleTransitions", 1, { from : this.state, to, trigger });
        this.emit("lag.lifecycle.transition", { from : this.state, to, trigger });
        this.state = to;
        // As the lifecycle factory: a span for each hidden or frozen period, to the next transition
        const time = Date.now();
        this.period?.end(time);
        this.period = undefined;
        const period = to === "hidden" ? S.hidden : to === "frozen" ? S.frozen : undefined;
        if (period) this.period = this.childSpan(period, time, { trigger });
        // As the page-view vitals: the span of the view ends when the page is not visible
        if (to !== "active" && to !== "passive") this.endViewSpan(this.view, time);
    }

    /** One pressure record: the histogram, and an event when the state of the source changes, as the library. */
    pressure(source: string, ordinal: number): void {
        this.record("pressureState", ordinal, { source });
        const state = at(PRESSURE_STATES, ordinal);
        this.pressureStates ??= {};
        const previous = this.pressureStates[source];
        if (previous === state) return;
        this.pressureStates[source] = state;
        this.emit("lag.pressure.change", { source, state, ...(previous ? { previous_state : previous } : {}) });
    }

    async flush(): Promise<void> {
        await Promise.allSettled([this.meterProvider.forceFlush(), this.loggerProvider.forceFlush(), this.tracerProvider.forceFlush()]);
    }

    /** The worker's own hang report: OTLP/HTTP JSON straight to /v1/logs. */
    async postWorkerHangReport(phase: string, durationMs: number): Promise<void> {
        const body = encodeOtlpLogs(
            { "service.name" : this.profile.service, "service.version" : this.profile.version, "service.instance.id" : this.workerInstanceId },
            "@mark1russell7/lag/worker",
            [{
                timeMs : Date.now(),
                eventName : "lag.main_thread.hang",
                severityText : "WARN",
                severityNumber : 13,
                body : `Main thread hang ${phase}`,
                attributes : { "lag.page_view.id" : this.view.id, phase, duration_ms : durationMs },
            }],
        );
        const result: WorkerReport = { phase, pageViewId : this.view.id, workerInstanceId : this.workerInstanceId };
        try {
            const response = await fetch(`${ENDPOINT}/v1/logs`, {
                method : "POST",
                headers : { "Content-Type" : "application/json", Origin : PAGE_ORIGIN },
                body,
                keepalive : true,
            });
            result.status = response.status;
            result.allowOrigin = response.headers.get("access-control-allow-origin");
            result.response = await response.text();
        } catch (error) {
            result.error = String(error);
        }
        workerReports.push(result);
        counts.events["lag.main_thread.hang"] = (counts.events["lag.main_thread.hang"] ?? 0) + 1;
    }

    // -----------------------------------------------------------------------
    // Vitals: the histogram gets the value at the first report of a page
    // view; each change also sends a browser.web_vital event.
    // -----------------------------------------------------------------------

    vitalValues(view: View): VitalValues {
        const p = this.profile;
        const restored = view.navigationType === "back-forward-cache" || view.navigationType === "soft-navigation";
        const values: VitalValues = {};
        if (!view.ttfb && !restored) view.ttfb = p.navigation === "prerender" ? 0 : lognormal(p.mobile ? 520 : 260, 0.6);
        if (!view.fcp) view.fcp = restored ? lognormal(90, 0.4) : (view.ttfb ?? 0) + lognormal(p.mobile ? 1_100 : 650, 0.5);
        if (!view.lcp) view.lcp = view.fcp + lognormal(restored ? 60 : 550, 0.7);
        if (!restored) values.ttfb = view.ttfb as number;
        values.fcp = view.fcp;
        values.lcp = view.lcp;
        values.cls = view.cls;
        if (this.has("eventTiming") && view.inp > 0) values.inp = view.inp;
        return values;
    }

    reportVitals(view: View): void {
        const values = this.vitalValues(view);
        for (const [name, value] of Object.entries(values) as [VitalName, number][]) {
            const last = view.last[name];
            if (last === undefined) {
                // As the library: the histogram gets the first reported value of each vital of a view.
                this.record(VITAL_METRICS[name], value, { navigation_type : view.navigationType });
            }
            if (last === value) continue;
            const { good, poor } = VITAL_THRESHOLDS[name];
            const attribution = name === "lcp"
                ? { "lag.web_vital.target" : "main > img.hero", "lag.web_vital.url" : "https://shop.example/img/hero.avif" }
                : name === "cls" ? { "lag.web_vital.target" : "div.banner" }
                    : name === "inp" ? { "lag.web_vital.target" : "button#buy" } : {};
            this.logger.emit({
                eventName : "browser.web_vital",
                severityText : "INFO",
                severityNumber : 9,
                attributes : {
                    "browser.web_vital.name" : name,
                    "browser.web_vital.value" : value,
                    "browser.web_vital.delta" : value - (last ?? 0),
                    "browser.web_vital.id" : `${view.id}-${name}`,
                    "browser.web_vital.rating" : value <= good ? "good" : value <= poor ? "needs-improvement" : "poor",
                    "browser.web_vital.navigation_type" : view.navigationType,
                    "lag.page_view.id" : view.id,
                    "lag.page_view.url" : view.url,
                    "session.id" : this.sessionId,
                    ...attribution,
                },
            });
            counts.events["browser.web_vital"] = (counts.events["browser.web_vital"] ?? 0) + 1;
            view.last[name] = value;
        }
        view.reported = true;
    }

    // -----------------------------------------------------------------------
    // One second of page life
    // -----------------------------------------------------------------------

    async tick(): Promise<void> {
        const p = this.profile;
        const t = this.t;

        if (t === 0) {
            this.log("info", 9, "Lag monitors started", { type : "setupAllMonitors" });
            this.record("clockResolution", p.resolutionMs);
            if (p.abandonedHang) await this.reportAbandonedHang(p.abandonedHang.durationMs);
        }

        await this.lifecycleEvents(t);

        if (this.state === "frozen") {
            this.t++;
            return;
        }
        if (p.hang && t >= p.hang.atS && t < p.hang.atS + Math.ceil(p.hang.durationMs / 1000)) {
            await this.hang(t);
            this.t++;
            return;
        }

        const visible = this.state === "active" || this.state === "passive";
        if (visible) this.foregroundMonitors(t);
        else this.record("samplesDiscarded", 10, { reason : "hidden" });

        this.backgroundMonitors(t, visible);
        this.t++;
    }

    async lifecycleEvents(t: number): Promise<void> {
        const p = this.profile;
        if (p.blur && t === p.blur[0]) this.transition("passive", "blur");
        if (p.blur && t === p.blur[1]) this.transition("active", "focus");

        if (p.hidden && t === p.hidden[0]) {
            this.transition("hidden", "visibilitychange");
            if (!this.view.reported) this.reportVitals(this.view);
            await this.flush(); // otel-ts flushes on every page hide
        }
        if (p.hidden && t === p.hidden[1]) {
            this.transition("active", "visibilitychange");
            this.view.inp = Math.max(this.view.inp, lognormal(260, 0.4)); // a slow interaction after the return
            this.reportVitals(this.view); // a change: an event only
        }

        if (p.frozen) {
            const [hideAt, freezeAt, resumeAt, showAt] = p.frozen;
            if (t === hideAt) {
                this.transition("hidden", "visibilitychange");
                if (!this.view.reported) this.reportVitals(this.view);
                await this.flush();
            }
            if (t === freezeAt) this.transition("frozen", "freeze");
            if (t === resumeAt) {
                this.transition("hidden", "resume");
                this.record("samplesDiscarded", 1, { reason : "frozen" });
            }
            if (t === showAt) this.transition("active", "visibilitychange");
        }

        if (p.bfcache && t === p.bfcache[0]) {
            this.reportVitals(this.view);
            this.transition("frozen", "pagehide");
            await this.flush();
        }
        if (p.bfcache && t === p.bfcache[1]) {
            this.transition("active", "pageshow");
            this.newView("back-forward-cache");
        }

        if (p.softNavigationAtS !== undefined && t === p.softNavigationAtS) {
            this.reportVitals(this.view);
            this.newView("soft-navigation");
        }

        if (p.report && t === p.report.atS) {
            const report = p.report.type === "intervention"
                ? { id : "HeavyAdIntervention", message : "Ad was removed because its CPU usage exceeded the limit.", source_file : "https://ads.example/ad.js", line_number : 118 }
                : { id : "UnloadHandler", message : "Unload event listeners are deprecated and will be removed.", source_file : "https://shop.example/assets/legacy.js", line_number : 42 };
            this.record("browserReports", 1, { type : p.report.type });
            this.emit("lag.browser_report", { type : p.report.type, ...report });
        }

        if (p.clockJump && t === p.clockJump.atS) {
            const { direction, kind, magnitudeMs } = p.clockJump;
            this.record("clockJumps", 1, { direction, kind });
            this.emit("lag.clock.jump", {
                direction, kind, magnitude_ms : magnitudeMs,
                skew_ms : round(uniform(0.5, 3), 0.001), lateness_ms : kind === "suspend" ? magnitudeMs : round(uniform(0, 4), 0.001),
            });
            if (kind === "suspend") {
                // The episode starts when the system stopped: the event and the span have that time
                const startedAt = Date.now() - magnitudeMs;
                this.record("stalls", 1, { kind : "suspend" });
                this.record("stallDuration", magnitudeMs, { kind : "suspend" });
                this.record("samplesDiscarded", 1, { reason : "suspend" });
                this.emit("lag.stall", { kind : "suspend", duration_ms : magnitudeMs }, startedAt);
                this.childSpan(S.stall, startedAt, { kind : "suspend", duration_ms : magnitudeMs }, startedAt + magnitudeMs);
            }
        }
    }

    /**
     * The journal of an earlier page of the origin: that page did not survive
     * its hang. As the journal reader of the worker monitor: the event has the
     * time of the start of the hang. The span of the hang (recordHangSpan) is
     * in the trace of the page that hung, because the record has the identity
     * of the span of its view. It has a link to the current view of this page.
     */
    async reportAbandonedHang(durationMs: number): Promise<void> {
        const hung = await sendHungPageTrace(this.profile, durationMs);
        const attributes = { phase : "abandoned", duration_ms : durationMs, "lag.hang.page_id" : hung.pageId, "lag.hang.source" : "journal" };
        this.record("hangs", 1, { outcome : "abandoned" });
        this.record("hangDuration", durationMs, { outcome : "abandoned" });
        this.emit("lag.main_thread.hang", attributes, hung.hangStartedAt);
        this.spans.record(S.hang, {
            startTime : hung.hangStartedAt,
            endTime : hung.hangStartedAt + durationMs,
            attributes,
            parent : hung.viewSpan,
            links : [this.view.span.identity],
        });
        abandonedHangs.push({
            pageId : hung.pageId,
            instanceId : hung.instanceId,
            viewId : hung.viewId,
            traceId : hung.viewSpan.traceId,
            spanId : hung.viewSpan.spanId,
            durationMs,
            // The spans in the span of the view of the page that hung
            spans : { [S.hidden.name] : 1, [S.hang.name] : 1 },
            reporter : { index : this.index, instanceId : this.instanceId, viewId : this.view.id, ...this.view.span.identity },
        });
    }

    /** A main-thread hang: the page runs nothing; only the worker reports. */
    async hang(t: number): Promise<void> {
        const hang = this.profile.hang;
        if (hang === undefined) return;
        const { atS, durationMs } = hang;
        if (t === atS + 5) await this.postWorkerHangReport("started", 5_000); // the 5 s hang threshold
        if (t === atS + Math.ceil(durationMs / 1000) - 1) {
            await this.postWorkerHangReport("ended", durationMs);
            // The main thread runs again: the queued heartbeats arrive late.
            for (let waited = durationMs; waited > 0; waited -= 1000) this.record("workerMainBlock", waited);
            this.record("hangs", 1, { outcome : "ended" });
            this.record("hangDuration", durationMs, { outcome : "ended" });
            this.record("stalls", 1, { kind : "hang" });
            this.record("stallDuration", durationMs, { kind : "hang" });
            // The time of each event is the start of the hang
            const startedAt = Date.now() - durationMs;
            this.emit("lag.main_thread.hang", { phase : "ended", duration_ms : durationMs }, startedAt);
            this.emit("lag.stall", { kind : "hang", duration_ms : durationMs }, startedAt);
            // As recordHangSpan and the stall of the measurement conditions: spans with the real start and end
            this.childSpan(S.hang, startedAt, { phase : "ended", duration_ms : durationMs }, startedAt + durationMs);
            this.childSpan(S.stall, startedAt, { kind : "hang", duration_ms : durationMs }, startedAt + durationMs);
        }
    }

    foregroundMonitors(t: number): void {
        const p = this.profile;
        const view = this.view;

        // DriftLag: ten windows of about 100 ms each second, and the baseline.
        for (let i = 0; i < 10; i++) {
            const block = chance(0.02) ? lognormal(60, 0.8) : 0;
            this.record("drift", lognormal(0.6, 0.9) + block);
        }
        this.record("driftBaseline", p.timerMs * (1 + Math.abs(gauss()) * 0.05));

        // MacrotaskLag: one sample every 5 s.
        if (t % 5 === 0) this.record("macrotask", lognormal(0.35, 0.8) + (chance(0.08) ? lognormal(40, 0.7) : 0));

        // SchedulingFairnessMonitor: every 2 s.
        if (t % 2 === 0) {
            this.record("schedulingMicrotask", chance(0.6) ? 0 : uniform(0.001, 0.05));
            this.record("schedulingMacrotask", lognormal(0.3, 0.8) + (chance(0.05) ? lognormal(25, 0.6) : 0));
            this.record("schedulingMessageChannel", lognormal(0.08, 0.8) + (chance(0.05) ? lognormal(20, 0.6) : 0));
        }

        // FrameTimingMonitor: about 60 frames each second.
        const dropped = chance(0.25) ? Math.floor(uniform(1, 9)) : 0;
        for (let i = 0; i < 60 - dropped; i++) this.record("frameDelta", 16.67 + gauss() * 0.4);
        if (dropped > 0) this.record("frameDelta", 16.67 * (dropped + 1));
        this.record("frames", 60 - dropped, { outcome : "delivered" });
        if (dropped > 0) this.record("frames", dropped, { outcome : "dropped" });

        // LongAnimationFrameMonitor
        if (this.has("loaf") && (chance(0.4) || t === 3)) {
            const duration = t === 3 ? 260 : 50 + lognormal(45, 0.8);
            const blocking = t === 3 ? 190 : Math.max(0, duration - 50 - uniform(0, 30));
            this.record("loafDuration", duration);
            this.record("loafBlocking", blocking);
            if (blocking >= 150) {
                const script = pick(SCRIPTS);
                const attributes = {
                    duration_ms : round(duration, 0.1), blocking_duration_ms : round(blocking, 0.1),
                    "script.invoker" : script.invoker, "script.invoker_type" : script.invokerType,
                    "script.source_url" : script.url, "script.duration_ms" : round(blocking * 0.8 + 40, 0.1),
                };
                // The time of the event and the start of the span is the start of the frame, which ended now
                const startedAt = Date.now() - duration;
                this.emit("lag.long_animation_frame", attributes, startedAt);
                this.childSpan(S.longAnimationFrame, startedAt, attributes, startedAt + duration);
            }
        }

        // LongCallbackMonitor (the add-on @mark1russell7/lag/async-context): callbacks of 50 ms or more.
        // The library sends at most 10 events and spans each minute, and this rate stays below it.
        if (this.has("longCallbacks") && (chance(0.12) || t === 4)) {
            const callback = t === 4 ? at(LONG_CALLBACKS, this.index % LONG_CALLBACKS.length) : pick(LONG_CALLBACKS);
            const duration = round(50 + lognormal(callback.medianMs - 50, 0.7), 0.1);
            this.record("longCallbackDuration", duration, { source_kind : callback.kind });
            const attributes = {
                duration_ms : duration,
                "callback.name" : callback.name,
                "callback.source" : callback.source,
                source_kind : callback.kind,
                ...(callback.operation ? { operation : callback.operation } : {}),
            };
            // The time of the event and the start of the span is the start of the callback, which ended now
            const startedAt = Date.now() - duration;
            this.emit("lag.long_callback", attributes, startedAt);
            this.childSpan(S.longCallback, startedAt, attributes, startedAt + duration);
        }

        // EventTimingMonitor: an interaction about every 3 s.
        if (this.has("eventTiming") && (t % 3 === 0) && chance(0.8)) {
            const interaction = rnd() < 0.6 ? "pointer" : rnd() < 0.75 ? "keyboard" : "other";
            const inputDelay = lognormal(3, 1.0);
            const processing = lognormal(interaction === "keyboard" ? 8 : 14, 0.9);
            const presentation = lognormal(10, 0.6);
            const duration = Math.max(16, round(inputDelay + processing + presentation, 8));
            this.record("eventDuration", duration, { interaction });
            this.record("eventInputDelay", inputDelay, { interaction });
            this.record("eventProcessing", processing, { interaction });
            this.record("eventPresentationDelay", presentation, { interaction });
            view.inp = Math.max(view.inp, duration);
        }

        // LayoutShiftMonitor: shifts without user input.
        if (chance(0.08)) {
            const score = Math.min(0.3, lognormal(0.01, 1.1));
            this.record("layoutShift", score);
            view.cls = round(view.cls + score, 0.0001);
        }

        // IdleAvailabilityMonitor: about five idle callbacks each second.
        if (this.has("idle")) {
            for (let i = 0; i < 5; i++) {
                const timedOut = chance(0.05);
                this.record("idleTimeRemaining", timedOut ? 0 : uniform(0.5, 49.9));
                this.record("idleGap", lognormal(45, 0.9));
                this.record("idleCallbacks", 1, { timed_out : timedOut ? "true" : "false" });
            }
        }

        // WorkerLagMonitor: one heartbeat each second.
        this.record("workerMainBlock", lognormal(0.5, 0.9) + (chance(0.05) ? lognormal(80, 0.7) : 0));
        this.record("workerSelfLag", lognormal(0.25, 0.7));
        if (t % 10 === 0) this.record("workerClockOffset", uniform(0.01, 0.6));

        // SharedLivenessMonitor (cross-origin isolated pages only)
        if (this.has("liveness") && chance(0.06)) this.record("livenessBlock", uniform(60, 900));

        // GCSignalDetector
        if (chance(0.15)) this.record("gcEvents", 1);

        // Vitals of a page view that is now visible for 5 s are known (FCP, LCP, TTFB).
        if (t - view.startT === 5 && !view.reported) this.vitalValues(view);
    }

    backgroundMonitors(t: number, visible: boolean): void {
        const p = this.profile;

        // MemoryMonitor: every 10 s.
        if (this.has("memory") && t % 10 === 0) {
            const used = (p.mobile ? 28e6 : 45e6) + t * 60e3 + Math.abs(gauss()) * 4e6;
            this.record("memoryUsed", used, { source : p.memorySource });
            if (p.memorySource === "legacy") this.record("memoryUsage", used / 2.17e9);
        }

        // ComputePressureMonitor: every 5 s.
        if (this.has("pressure") && t % 5 === 0) {
            const r = rnd();
            this.pressure("cpu", r < 0.7 ? 0 : r < 0.9 ? 1 : r < 0.98 ? 2 : 3);
            if (p.thermals) this.pressure("thermals", rnd() < 0.8 ? 0 : 1 + Math.floor(rnd() * 2));
        }

        // TimerThrottleDetector: every 10 s. Hidden tabs get throttled timers.
        if (t % 10 === 5) this.record("timerCalibrations", 1, { throttled : visible && !p.mobile ? "false" : chance(visible ? 0.3 : 0.9) ? "true" : "false" });

        // ClockDriftMonitor: every 5 s.
        if (t % 5 === 0) this.record("clockSkew", Math.abs(0.3 + t * 0.004 + gauss() * 0.2));
    }

    async close(): Promise<void> {
        if (!this.view.reported || this.view.inp !== this.view.last.inp || this.view.cls !== this.view.last.cls) {
            this.reportVitals(this.view);
        }
        this.transition("terminated", "pagehide");
        // otel-ts shuts the providers down on pagehide: the final export.
        await Promise.allSettled([this.meterProvider.shutdown(), this.loggerProvider.shutdown(), this.tracerProvider.shutdown()]);
    }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
    const profiles = PROFILES.slice(0, Number(args.pages));
    const startedAt = new Date();
    console.log(`Sending sample lag telemetry to ${ENDPOINT} for ${DURATION_S} s, ${profiles.length} page loads, export every ${EXPORT_INTERVAL_MS / 1000} s.`);

    const pages: Page[] = [];
    const open = new Set<Page>();
    for (let second = 0; second < DURATION_S; second++) {
        const tickStart = Date.now();
        for (const [index, profile] of profiles.entries()) {
            if (second === profile.startS) {
                const page = new Page(profile, index);
                pages.push(page);
                open.add(page);
                console.log(`  ${second.toString().padStart(3)} s  page ${index} starts: ${profile.service} ${profile.navigation} instance ${page.instanceId}`);
            }
        }
        await Promise.all([...open].map(page => page.tick()));
        for (const page of [...open]) {
            if (page.t >= page.profile.lifeS) {
                open.delete(page);
                await page.close();
                console.log(`  ${second.toString().padStart(3)} s  page ${page.index} closed after ${page.t} s`);
            }
        }
        await new Promise(resolve => setTimeout(resolve, Math.max(0, 1000 - (Date.now() - tickStart))));
    }
    await Promise.all([...open].map(page => page.close()));

    const used = new Set(Object.keys(counts.metrics));
    const missing = METRICS.filter(m => !used.has(m.name)).map(m => m.name);
    const summary = {
        endpoint : ENDPOINT,
        startedAt : startedAt.toISOString(),
        endedAt : new Date().toISOString(),
        exportIntervalS : EXPORT_INTERVAL_MS / 1000,
        pages : pages.map(page => ({
            index : page.index,
            service : page.profile.service,
            instanceId : page.instanceId,
            workerInstanceId : page.workerInstanceId,
            sessionId : page.sessionId,
            // The trace of each view: the identity of its root span, and the number of spans in it by name
            views : page.views.map(v => ({ id : v.id, navigationType : v.navigationType, ...v.span.identity, spans : v.spans })),
        })),
        abandonedHangs,
        workerReports,
        metricsWithoutValues : missing,
        counts,
    };
    if (args.summary) writeFileSync(args.summary, JSON.stringify(summary, null, 2));

    console.log(`Recorded ${Object.values(counts.metrics).reduce((a, b) => a + b, 0)} measurements in ${used.size} of ${METRICS.length} metrics and ${Object.keys(counts.attributeSets).length} attribute sets.`);
    console.log(`Events: ${JSON.stringify(counts.events)}; app logs: ${counts.appLogs}.`);
    console.log(`Spans: ${JSON.stringify(counts.spans)}; traces of page views: ${pages.reduce((n, page) => n + page.views.length, 0)}, abandoned hangs in the trace of the hung page: ${abandonedHangs.length}.`);
    for (const report of workerReports) {
        console.log(`Worker hang report (${report.phase}): HTTP ${report.status ?? report.error}, Access-Control-Allow-Origin: ${report.allowOrigin}`);
    }
    if (missing.length > 0) {
        console.error(`Metrics without values: ${missing.join(", ")}`);
        process.exitCode = 1;
    }
    if (workerReports.some(r => r.status !== 200)) process.exitCode = 1;
}

await main();
