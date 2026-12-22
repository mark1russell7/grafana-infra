#!/usr/bin/env node
/**
 * Writes config/grafana/provisioning/dashboards/lag-monitor.json, the Lag
 * Monitor dashboard, from the panel definitions in this file.
 *
 * Query rules:
 * - Native histograms: aggregate first, then take the quantile:
 *   histogram_quantile(0.95, sum(rate(x[$__rate_interval]))).
 * - Counters: rate(), never the raw cumulative value.
 * - A metric query (Mimir) never groups by instance or session. It can
 *   filter by one instance (the Page load variable).
 * - One Loki query groups by page load and session: the Page loads table.
 *   It is a topk(50) instant query of the event counts over the time range.
 *   Thus it gives at most 50 rows, one for each page load, not a time
 *   series for each page load. A click on a row selects that page load.
 *
 * Usage: node scripts/build-dashboards.ts [--list]
 *   --list prints each panel and its queries.
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { METRICS, VITAL_THRESHOLDS } from "./lib/lag-catalog.ts";

/** A Grafana datasource reference. */
interface Datasource {
    readonly type: string;
    readonly uid: string;
}

/** A query of a panel: the datasource and the fields of its kind. */
interface Target {
    readonly datasource: Datasource;
    readonly [key: string]: unknown;
}

/** A panel of the dashboard before the layout: `w` and `h` become the grid position. */
interface Panel {
    readonly type: string;
    readonly w?: number;
    readonly h?: number;
    readonly targets?: readonly Target[];
    readonly [key: string]: unknown;
}

/** The options of the PromQL helpers: the group, more matchers and the range of the rate. */
interface QueryOptions {
    readonly by?: string | undefined;
    readonly matchers?: readonly string[] | undefined;
    readonly range?: string | undefined;
}

/** The thresholds of a Grafana field. */
interface Thresholds {
    readonly mode: string;
    readonly steps: readonly { readonly color: string; readonly value: number | null }[];
}

/** A field override of a Grafana panel. */
interface Override {
    readonly matcher: { readonly id: string; readonly options: string };
    readonly properties: readonly { readonly id: string; readonly value: unknown }[];
}

const OUTPUT = fileURLToPath(new URL("../config/grafana/provisioning/dashboards/lag-monitor.json", import.meta.url));

const MIMIR: Datasource = { type : "prometheus", uid : "mimir" };
const LOKI: Datasource = { type : "loki", uid : "loki" };
const TEMPO: Datasource = { type : "tempo", uid : "tempo" };
const SERVICE = 'service_name=~"$service_name"';
const NAV = 'navigation_type=~"$navigation_type"';
/** One page load (one SDK instance), or all of them. Mimir makes the instance label from service.instance.id. */
const INSTANCE = 'instance=~"$instance"';

/**
 * The lag events of the selected services and page loads, with the event
 * name matcher `name` (for example `="lag.stall"`). In Loki, the resource
 * attribute service.instance.id is the structured metadata
 * service_instance_id.
 */
const events = (name: string): string => `{service_name=~"$service_name", event_name${name}} | service_instance_id=~"$instance"`;

// ---------------------------------------------------------------------------
// PromQL helpers
// ---------------------------------------------------------------------------

function selector(metric: string, ...matchers: string[]): string {
    return `${metric}{${[SERVICE, INSTANCE, ...matchers].join(", ")}}`;
}

/** The rate of a native histogram, summed: one histogram for the fleet (or for each `by` group). */
function sumRate(metric: string, { by, matchers = [], range = "$__rate_interval" }: QueryOptions = {}): string {
    return `sum${by ? ` by (${by})` : ""} (rate(${selector(metric, ...matchers)}[${range}]))`;
}

function quantile(q: number, metric: string, options?: QueryOptions): string {
    return `histogram_quantile(${q}, ${sumRate(metric, options)})`;
}

/** Observations per minute of a native histogram. */
function observationsPerMinute(metric: string, options?: QueryOptions): string {
    return `60 * histogram_count(${sumRate(metric, options)})`;
}

/** A counter as a rate per minute. */
function perMinute(metric: string, { by, matchers = [] }: QueryOptions = {}): string {
    return `60 * sum${by ? ` by (${by})` : ""} (rate(${selector(metric, ...matchers)}[$__rate_interval]))`;
}

// ---------------------------------------------------------------------------
// Panel helpers
// ---------------------------------------------------------------------------

const prom = (expr: string, legendFormat: string, extra: Record<string, unknown> = {}): Target => ({ datasource : MIMIR, expr, legendFormat, range : true, instant : false, ...extra });
const promInstant = (expr: string, legendFormat: string, extra: Record<string, unknown> = {}): Target => ({ datasource : MIMIR, expr, legendFormat, range : false, instant : true, ...extra });
const loki = (expr: string, legendFormat: string, extra: Record<string, unknown> = {}): Target => ({ datasource : LOKI, expr, legendFormat, queryType : "range", ...extra });
const lokiInstant = (expr: string, legendFormat: string, extra: Record<string, unknown> = {}): Target => ({ datasource : LOKI, expr, legendFormat, queryType : "instant", ...extra });

/** p50, p95 and p99 of one native histogram. */
function quantileTargets(metric: string, options: QueryOptions = {}, quantiles: readonly number[] = [0.5, 0.95, 0.99]): Target[] {
    const suffix = options.by ? ` {{${options.by}}}` : "";
    return quantiles.map((q) => prom(quantile(q, metric, options), `p${Math.round(q * 100)}${suffix}`));
}

function vitalThresholds(name: keyof typeof VITAL_THRESHOLDS): Thresholds {
    const { good, poor } = VITAL_THRESHOLDS[name];
    return {
        mode : "absolute",
        steps : [
            { color : "green", value : null },
            { color : "orange", value : good },
            { color : "red", value : poor },
        ],
    };
}

const panels: Panel[] = [];

/** The datasource of a panel: the one of its first query. */
function datasourceOf(targets: readonly Target[]): Datasource {
    const first = targets[0];
    if (first === undefined) throw new Error("A panel needs at least one query.");
    return first.datasource;
}

function row(title: string): void {
    panels.push({ type : "row", title, collapsed : false, panels : [] });
}

/** The options of a time series panel. */
interface TimeseriesOptions {
    readonly unit?: string;
    readonly w?: number;
    readonly h?: number;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
    readonly decimals?: number | undefined;
    readonly stack?: boolean;
    readonly bars?: boolean;
    readonly thresholds?: Thresholds | undefined;
    readonly overrides?: readonly Override[];
    readonly legend?: string;
    readonly interval?: string | undefined;
}

function timeseries(title: string, description: string, targets: readonly Target[], { unit = "ms", w = 12, h = 8, min = 0, max, decimals, stack = false, bars = false, thresholds, overrides = [], legend = "list", interval }: TimeseriesOptions = {}): void {
    panels.push({
        type : "timeseries",
        title,
        description,
        datasource : datasourceOf(targets),
        ...(interval ? { interval } : {}),
        w, h,
        fieldConfig : {
            defaults : {
                unit,
                ...(min === undefined ? {} : { min }),
                ...(max === undefined ? {} : { max }),
                ...(decimals === undefined ? {} : { decimals }),
                color : { mode : "palette-classic" },
                custom : {
                    drawStyle : bars ? "bars" : "line",
                    lineWidth : 1,
                    fillOpacity : bars ? 60 : stack ? 40 : 8,
                    showPoints : "never",
                    spanNulls : false,
                    stacking : { mode : stack ? "normal" : "none", group : "A" },
                    ...(thresholds ? { thresholdsStyle : { mode : "dashed" } } : {}),
                },
                ...(thresholds ? { thresholds } : {}),
            },
            overrides,
        },
        options : {
            legend : { displayMode : legend, placement : "bottom", showLegend : true },
            tooltip : { mode : "multi", sort : "desc" },
        },
        targets,
    });
}

/** The options of a stat panel. */
interface StatOptions {
    readonly unit?: string;
    readonly w?: number;
    readonly h?: number;
    readonly thresholds?: Thresholds | undefined;
    readonly decimals?: number | undefined;
    readonly calcs?: readonly string[];
    readonly graph?: boolean;
}

function stat(title: string, description: string, targets: readonly Target[], { unit = "ms", w = 4, h = 4, thresholds, decimals, calcs = ["lastNotNull"], graph = true }: StatOptions = {}): void {
    panels.push({
        type : "stat",
        title,
        description,
        datasource : datasourceOf(targets),
        w, h,
        fieldConfig : {
            defaults : {
                unit,
                ...(decimals === undefined ? {} : { decimals }),
                color : { mode : "thresholds" },
                thresholds : thresholds ?? { mode : "absolute", steps : [{ color : "text", value : null }] },
            },
            overrides : [],
        },
        options : {
            reduceOptions : { calcs, fields : "", values : false },
            colorMode : thresholds ? "background" : "value",
            graphMode : graph ? "area" : "none",
            textMode : "auto",
            justifyMode : "auto",
            orientation : "auto",
            showPercentChange : false,
        },
        targets,
    });
}

/** A table of Loki instant metric queries: one row for each label set, one column for each query. */
/** The options of a table of metric queries. */
interface MetricTableOptions {
    readonly w?: number;
    readonly h?: number;
    readonly rename?: Readonly<Record<string, string>>;
    readonly sortBy?: string;
    readonly units?: Readonly<Record<string, string>>;
}

function metricTable(title: string, description: string, targets: readonly Target[], { w = 12, h = 8, rename = {}, sortBy, units = {} }: MetricTableOptions = {}): void {
    panels.push({
        type : "table",
        title,
        description,
        datasource : datasourceOf(targets),
        w, h,
        fieldConfig : {
            defaults : { custom : { align : "auto", cellOptions : { type : "auto" } } },
            overrides : Object.entries(units).map(([name, unit]) => ({
                matcher : { id : "byName", options : name },
                properties : [{ id : "unit", value : unit }, ...(unit === "none" ? [{ id : "decimals", value : 0 }] : [])],
            })),
        },
        options : { showHeader : true, cellHeight : "sm", ...(sortBy ? { sortBy : [{ displayName : sortBy, desc : true }] } : {}) },
        targets,
        transformations : [
            { id : "labelsToFields", options : { mode : "columns" } },
            { id : "merge", options : {} },
            { id : "organize", options : { excludeByName : { Time : true }, renameByName : rename } },
        ],
    });
}

/**
 * A data link that opens the trace with the ID in the cell, in Explore with
 * the Tempo datasource. It is an internal link: Grafana makes the URL of
 * Explore, with the time range of the dashboard.
 */
const traceLink = (title: string): Record<string, unknown> => ({
    title,
    url : "",
    internal : {
        datasourceUid : TEMPO.uid,
        datasourceName : "Tempo",
        query : { refId : "A", datasource : TEMPO, queryType : "traceql", query : "${__value.raw}" },
    },
});

/**
 * A table of recent log lines (events), with the chosen structured-metadata
 * fields as columns. `links` gives the data links of a field, `widths` the
 * width of its column in pixels, and `mappings` the value mappings of a field.
 */
/** The options of a table of log lines. */
interface EventTableOptions {
    readonly w?: number;
    readonly h?: number;
    readonly rename?: Readonly<Record<string, string>>;
    readonly units?: Readonly<Record<string, string>>;
    readonly links?: Readonly<Record<string, unknown>>;
    readonly widths?: Readonly<Record<string, number>>;
    readonly mappings?: Readonly<Record<string, unknown>>;
}

function eventTable(title: string, description: string, expr: string, fields: readonly string[], { w = 24, h = 9, rename = {}, units = {}, links = {}, widths = {}, mappings = {} }: EventTableOptions = {}): void {
    const properties: Record<string, { id: string; value: unknown }[]> = {};
    const add = (name: string, property: { id: string; value: unknown }): void => {
        (properties[rename[name] ?? name] ??= []).push(property);
    };
    for (const [name, unit] of Object.entries(units)) add(name, { id : "unit", value : unit });
    for (const [name, value] of Object.entries(links)) add(name, { id : "links", value });
    for (const [name, value] of Object.entries(widths)) add(name, { id : "custom.width", value });
    for (const [name, value] of Object.entries(mappings)) add(name, { id : "mappings", value });
    panels.push({
        type : "table",
        title,
        description,
        datasource : LOKI,
        w, h,
        fieldConfig : {
            defaults : { custom : { align : "auto", cellOptions : { type : "auto" } } },
            overrides : Object.entries(properties).map(([name, value]) => ({ matcher : { id : "byName", options : name }, properties : value })),
        },
        options : { showHeader : true, cellHeight : "sm", sortBy : [{ displayName : "Time", desc : true }] },
        targets : [{ ...loki(expr, ""), maxLines : 200 }],
        transformations : [
            { id : "extractFields", options : { source : "labels", format : "auto", replace : false, keepTime : false } },
            { id : "filterFieldsByName", options : { include : { names : ["Time", ...fields] } } },
            {
                id : "organize",
                options : {
                    indexByName : Object.fromEntries(["Time", ...fields].map((f, i) => [f, i])),
                    renameByName : rename,
                },
            },
        ],
    });
}

/**
 * A table of the traces that a TraceQL query finds (a Tempo search): one row
 * for each trace, with its start and its duration. A click on a trace ID
 * opens the trace.
 */
function traceTable(title: string, description: string, query: string, { w = 24, h = 8 }: { readonly w?: number; readonly h?: number } = {}): void {
    panels.push({
        type : "table",
        title,
        description,
        datasource : TEMPO,
        w, h,
        fieldConfig : { defaults : { custom : { align : "auto", cellOptions : { type : "auto" } } }, overrides : [] },
        options : { showHeader : true, cellHeight : "sm" },
        targets : [{ datasource : TEMPO, queryType : "traceql", query, limit : 50, tableType : "traces" }],
    });
}

/**
 * A table of the page loads (service_instance_id) with lag events, and of
 * their sessions. A click on a page load sets the variable $instance.
 */
function pageLoadTable(title: string, description: string): void {
    const expr = `topk(50, sum by (service_instance_id, session_id) (count_over_time(${events('=~".+"')} | session_id=~"\${session_id:regex}.*" [$__range])))`;
    panels.push({
        type : "table",
        title,
        description,
        datasource : LOKI,
        w : 24, h : 8,
        fieldConfig : {
            defaults : { custom : { align : "auto", cellOptions : { type : "auto" } } },
            overrides : [{
                matcher : { id : "byName", options : "Page load" },
                properties : [{
                    id : "links",
                    value : [{
                        title : "Show only this page load",
                        url : "/d/lag-monitor/lag-monitor?var-instance=${__value.raw}&var-service_name=${service_name}&${__url_time_range}",
                    }],
                }],
            }],
        },
        options : { showHeader : true, cellHeight : "sm", sortBy : [{ displayName : "Events", desc : true }] },
        targets : [lokiInstant(expr, "")],
        // As metricTable: one column for each label, then one row for each series. The value field of one
        // instant query is "Value" or "Value #A", by the version of Grafana.
        transformations : [
            { id : "labelsToFields", options : { mode : "columns" } },
            { id : "merge", options : {} },
            {
                id : "organize",
                options : {
                    excludeByName : { Time : true },
                    indexByName : { service_instance_id : 0, session_id : 1, Value : 2, "Value #A" : 2 },
                    renameByName : { service_instance_id : "Page load", session_id : "Session", Value : "Events", "Value #A" : "Events" },
                },
            },
        ],
    });
}

/**
 * The annotation layers: one for each kind of event. The dashboard has a
 * switch for each one. Each layer follows $service_name and $instance. The
 * time of an event is its occurrence (the start, for an event with a
 * duration), thus a mark is at the time of the metric values that it explains.
 * The layers with many events are off by default: turn them on for one page
 * load.
 */
function annotation(name: string, eventName: string, { color, enable = false, title, text, tags }: { readonly color: string; readonly enable?: boolean; readonly title: string; readonly text: string; readonly tags: string }): Record<string, unknown> {
    // logfmt parses the line of the event (name key=value ...), thus the templates can use each attribute
    const expr = `${events(`="${eventName}"`)} | logfmt`;
    return {
        name,
        datasource : LOKI,
        enable,
        hide : false,
        iconColor : color,
        // The Loki datasource of Grafana 13 reads the query and the formats from the annotation itself
        // (annotationQuery). The target has the same query, for the editor and for verify-pipeline.
        expr,
        instant : false,
        maxLines : 500,
        target : { refId : "Anno", expr, queryType : "range" },
        titleFormat : title,
        textFormat : text,
        tagKeys : tags,
    };
}

const ANNOTATIONS = [
    annotation("Hangs", "lag.main_thread.hang", { color : "red", enable : true, title : "Hang {{phase}}", text : "{{duration_ms}} ms, source {{lag_hang_source}}", tags : "phase,lag_hang_source" }),
    annotation("Stalls", "lag.stall", { color : "orange", enable : true, title : "Stall: {{kind}}", text : "{{duration_ms}} ms", tags : "kind" }),
    annotation("Page views", "lag.page_view.start", { color : "blue", title : "Page view: {{navigation_type}}", text : "{{lag_page_view_url}}", tags : "navigation_type" }),
    annotation("Lifecycle", "lag.lifecycle.transition", { color : "purple", title : "{{from}} to {{to}}", text : "{{trigger}}", tags : "trigger" }),
    annotation("Compute pressure", "lag.pressure.change", { color : "yellow", title : "Pressure {{source}}: {{state}}", text : "from {{previous_state}}", tags : "source,state" }),
    annotation("Clock jumps", "lag.clock.jump", { color : "#8f8f8f", title : "Clock {{kind}} {{direction}}", text : "{{magnitude_ms}} ms", tags : "kind" }),
    annotation("Long animation frames", "lag.long_animation_frame", { color : "#b877d9", title : "Long animation frame", text : "{{blocking_duration_ms}} ms blocking, {{script_invoker}}", tags : "script_invoker_type" }),
    annotation("Browser reports", "lag.browser_report", { color : "#5794f2", title : "{{type}}: {{id}}", text : "{{message}}", tags : "type" }),
    annotation("Long callbacks", "lag.long_callback", { color : "#ff9830", title : "Long callback: {{callback_name}}", text : "{{duration_ms}} ms, {{callback_source}}, operation {{operation}}", tags : "source_kind" }),
];

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------

const rightAxis = (name: string, unit: string, decimals?: number): Override => ({
    matcher : { id : "byName", options : name },
    properties : [
        { id : "custom.axisPlacement", value : "right" },
        { id : "unit", value : unit },
        ...(decimals === undefined ? [] : [{ id : "decimals", value : decimals }]),
    ],
});

row("Overview");
stat("Active page loads",
    "Page loads (SDK instances) that sent drift samples in the minute before each point. Each page load has its own service.instance.id.",
    [prom(`count(count_over_time(${selector("lag_drift_histogram")}[1m])) or vector(0)`, "page loads")],
    { unit : "none", decimals : 0, calcs : ["last"] });
stat("Drift p95",
    "The 95th percentile of the drift lag of all page loads.",
    [prom(quantile(0.95, "lag_drift_histogram"), "p95")]);
stat("Heartbeat delay p95",
    "The 95th percentile of the worker heartbeat delivery delay: the lag that a random event sees.",
    [prom(quantile(0.95, "lag_worker_main_block_histogram"), "p95")]);
stat("INP p75",
    "Interaction to Next Paint, 75th percentile of the page views in the time range. Good: 200 ms or less. Poor: more than 500 ms.",
    [promInstant(`histogram_quantile(0.75, sum(increase(${selector("lag_web_vital_inp_histogram", NAV)}[$__range])))`, "INP p75")],
    { thresholds : vitalThresholds("inp"), graph : false });
stat("Hangs",
    "Main-thread hangs that the workers detected in the time range.",
    [promInstant(`sum(increase(${selector("lag_main_thread_hangs")}[$__range]))`, "hangs")],
    { unit : "none", decimals : 0, graph : false });
stat("Stalls",
    "Very long samples (hangs and suspends) in the time range.",
    [promInstant(`sum(increase(${selector("lag_stalls")}[$__range]))`, "stalls")],
    { unit : "none", decimals : 0, graph : false });

row("Drift (DriftLag)");
timeseries("Drift lag p50 / p95 / p99",
    "The lag of each window of chained timeouts (about 100 ms): its duration minus the idle duration of its steps. Each main-thread block in the window adds to it.",
    [...quantileTargets("lag_drift_histogram"), prom(`histogram_avg(${sumRate("lag_drift_histogram")})`, "mean")]);
timeseries("Drift baseline: timer granularity",
    "The idle duration of one timer step: the mean of the recent steps that are not blocks. An increase needs a probe that shows an idle thread, thus a sustained load does not change it. It is the timer granularity of the browser and the operating system. DriftLag subtracts it.",
    quantileTargets("lag_drift_baseline_histogram", {}, [0.5, 0.95]), { w : 6 });
timeseries("Drift windows per second",
    "Windows that DriftLag recorded each second, for all page loads. Windows of hidden or frozen pages are discarded.",
    [prom(`histogram_count(${sumRate("lag_drift_histogram")})`, "windows/s")], { unit : "none", w : 6 });

row("Macrotask (MacrotaskLag)");
timeseries("Macrotask queue delay p50 / p95 / p99",
    "The time that a zero-delay timeout waits in the task queue. Each page load measures one sample every 5 seconds.",
    [...quantileTargets("lag_macrotask_histogram"), prom(`histogram_avg(${sumRate("lag_macrotask_histogram")})`, "mean")], { w : 24 });

row("Scheduling fairness (SchedulingFairnessMonitor)");
const primitives: readonly (readonly [string, string])[] = [
    ["lag_scheduling_microtask_histogram", "microtask"],
    ["lag_scheduling_macrotask_histogram", "macrotask (setTimeout 0)"],
    ["lag_scheduling_message_channel_histogram", "MessageChannel"],
];
timeseries("Scheduling latency p50, by primitive",
    "The median latency of each scheduling primitive. The microtask latency stays near 0 and is the baseline.",
    primitives.map(([metric, label]) => prom(quantile(0.5, metric), label)));
timeseries("Scheduling latency p99, by primitive",
    "The 99th percentile latency of each scheduling primitive. A high macrotask or MessageChannel value shows a busy task queue.",
    primitives.map(([metric, label]) => prom(quantile(0.99, metric), label)));

row("Worker heartbeat (WorkerLagMonitor)");
timeseries("Heartbeat delivery delay: the lag that a random event sees",
    "The primary lag estimator. A worker sends a heartbeat each second from its own thread. The delay is the time that the heartbeat waited for the main thread. Heartbeats arrive at random times, as user events do.",
    [...quantileTargets("lag_worker_main_block_histogram"), prom(`histogram_avg(${sumRate("lag_worker_main_block_histogram")})`, "mean")]);
timeseries("Worker self-lag",
    "The lateness of the worker's own heartbeat timer. A high value shows that the worker itself did not run, so its heartbeat delays are not reliable then.",
    quantileTargets("lag_worker_self_lag_histogram"), { w : 6 });
timeseries("Worker clock offset",
    "The absolute offset between the worker clock and the main-thread clock, from the clock synchronization exchange.",
    quantileTargets("lag_worker_clock_offset_histogram"), { w : 6 });

row("Hangs (WorkerLagMonitor)");
timeseries("Hangs per minute, by outcome",
    "Main-thread hangs that the workers detected: the main thread did not acknowledge heartbeats. Abandoned: the page closed or crashed during the hang. The next page of the origin, another open page of the origin, or the page itself at its close reported it (lag.hang.source).",
    [prom(perMinute("lag_main_thread_hangs", { by : "outcome" }), "{{outcome}}")], { unit : "none", bars : true });
timeseries("Hang duration p50 / p95, by outcome",
    "The duration of each hang. For an abandoned hang, the duration until the worker saw the hang for the last time, or until the end of the page.",
    quantileTargets("lag_main_thread_hang_duration_histogram", { by : "outcome" }, [0.5, 0.95]));

row("Measurement conditions (stalls and discarded samples)");
timeseries("Stalls per minute, by kind",
    "Very long samples. A hang has no evidence of a suspend. A suspend overlaps evidence that the system stopped (for example, the device slept).",
    [prom(perMinute("lag_stalls", { by : "kind" }), "{{kind}}")], { unit : "none", w : 8, bars : true });
timeseries("Stall duration p50 / p95, by kind",
    "The duration of each very long sample.",
    quantileTargets("lag_stall_duration_histogram", { by : "kind" }, [0.5, 0.95]), { w : 8 });
timeseries("Samples discarded per minute, by reason",
    "Samples that a monitor did not record, because the page was hidden or frozen, or the system was suspended during the measurement window.",
    [prom(perMinute("lag_samples_discarded", { by : "reason" }), "{{reason}}")], { unit : "none", w : 8, stack : true });

row("Clock (ClockDriftMonitor and ClockReliabilityChecker)");
timeseries("Clock jumps per minute, by kind and direction",
    "Discontinuities between the wall clock and the monotonic clock. Suspend: the monotonic clock stopped while the device slept. Step: the system clock changed.",
    [prom(perMinute("lag_clock_jumps", { by : "kind, direction" }), "{{kind}} {{direction}}")], { unit : "none", w : 8, bars : true });
timeseries("Clock skew p50 / p95 / p99",
    "The absolute difference between Date.now() and the absolute monotonic clock (timeOrigin plus performance.now()).",
    quantileTargets("lag_clock_skew_histogram"), { w : 8 });
stat("performance.now() resolution",
    "The resolution of performance.now() of the page loads in the time range. Each page load measures it one time. Cross-origin isolated pages get 5 µs.",
    [
        promInstant(`histogram_quantile(0.5, sum(increase(${selector("lag_clock_resolution_histogram")}[$__range])))`, "p50"),
        promInstant(`histogram_quantile(0.95, sum(increase(${selector("lag_clock_resolution_histogram")}[$__range])))`, "p95"),
    ],
    { w : 8, h : 8, graph : false, decimals : 3 });

row("Long animation frames (LongAnimationFrameMonitor)");
timeseries("LoAF blocking duration p50 / p95 / p99",
    "The blocking duration of each long animation frame: the time over 50 ms of its long tasks.",
    quantileTargets("lag_loaf_blocking_histogram"), { w : 8 });
timeseries("LoAF duration p50 / p95 / p99",
    "The total duration of each long animation frame.",
    quantileTargets("lag_loaf_duration_histogram"), { w : 8 });
timeseries("Long animation frames per minute",
    "Long animation frames of all page loads, each minute.",
    [prom(observationsPerMinute("lag_loaf_duration_histogram"), "frames/min")], { unit : "none", w : 8 });
const loafEvents = events('="lag.long_animation_frame"');
const scriptLabels = "script_invoker_type, script_invoker, script_source_url";
metricTable("LoAF attribution: blocking time by script (events)",
    "From the lag.long_animation_frame events (frames that block 150 ms or more). The script is the script that blocked the frame most.",
    [
        lokiInstant(`sum by (${scriptLabels}) (sum_over_time(${loafEvents} | keep ${scriptLabels}, blocking_duration_ms | unwrap blocking_duration_ms [$__range]))`, ""),
        lokiInstant(`sum by (${scriptLabels}) (count_over_time(${loafEvents} | keep ${scriptLabels} [$__range]))`, ""),
    ],
    {
        w : 24,
        rename : { "Value #A" : "Blocking time", "Value #B" : "Frames", script_invoker_type : "Invoker type", script_invoker : "Invoker", script_source_url : "Script URL" },
        units : { "Value #A" : "ms", "Value #B" : "none" },
        sortBy : "Blocking time",
    });

row("Long callbacks (LongCallbackMonitor, the add-on @mark1russell7/lag/async-context)");
timeseries("Long callback duration p50 / p95 / p99",
    "The duration of each callback of 50 ms or more that the callback hook of async-browser-context measured. Only apps that enable the add-on send it, also from Firefox and Safari, which have no long animation frames.",
    quantileTargets("lag_long_callback_duration_histogram"), { w : 8 });
timeseries("Long callback duration p95, by source kind",
    "The p95 of the long callbacks of each source kind: timer, promise, event, await, observer, stream, lock, frame or other.",
    [prom(quantile(0.95, "lag_long_callback_duration_histogram", { by : "source_kind" }), "{{source_kind}}")], { w : 8 });
timeseries("Long callbacks per minute, by source kind",
    "The number of long callbacks of each source kind, each minute.",
    [prom(observationsPerMinute("lag_long_callback_duration_histogram", { by : "source_kind" }), "{{source_kind}}")], { unit : "none", w : 8, stack : true, bars : true });
const longCallbackEvents = events('="lag.long_callback"');
const callbackLabels = "operation, callback_name, callback_source, source_kind";
metricTable("Long callbacks by operation and callback (events)",
    "From the lag.long_callback events: the total time and the number of the long callbacks of each operation and function. The operation comes from a function of the app, for example the name of the active span. The add-on sends at most 10 events each minute for each page.",
    [
        lokiInstant(`sum by (${callbackLabels}) (sum_over_time(${longCallbackEvents} | keep ${callbackLabels}, duration_ms | unwrap duration_ms [$__range]))`, ""),
        lokiInstant(`sum by (${callbackLabels}) (count_over_time(${longCallbackEvents} | keep ${callbackLabels} [$__range]))`, ""),
    ],
    {
        w : 24,
        rename : { "Value #A" : "Total time", "Value #B" : "Callbacks", operation : "Operation", callback_name : "Callback", callback_source : "Source", source_kind : "Source kind" },
        units : { "Value #A" : "ms", "Value #B" : "none" },
        sortBy : "Total time",
    });

row("Event timing (EventTimingMonitor)");
timeseries("Event duration p95, by interaction type",
    "The duration of each interaction event of 16 ms or more, from the input to the next paint.",
    [prom(quantile(0.95, "lag_event_duration_histogram", { by : "interaction" }), "{{interaction}}")], { w : 8 });
timeseries("Event phases p95",
    "Where the time of an interaction goes: the input delay before the handlers, the processing time of the handlers, and the presentation delay to the next paint.",
    [
        prom(quantile(0.95, "lag_event_input_delay_histogram"), "input delay"),
        prom(quantile(0.95, "lag_event_processing_histogram"), "processing"),
        prom(quantile(0.95, "lag_event_presentation_delay_histogram"), "presentation delay"),
    ], { w : 8 });
timeseries("Interactions per minute, by interaction type",
    "Interaction events of 16 ms or more, each minute.",
    [prom(observationsPerMinute("lag_event_duration_histogram", { by : "interaction" }), "{{interaction}}")], { unit : "none", w : 8, stack : true });

row("Layout shift (LayoutShiftMonitor)");
timeseries("Layout shift score p50 / p95 / p99",
    "The score of each layout shift that did not follow user input.",
    quantileTargets("lag_layout_shift_histogram"), { unit : "none", decimals : 3 });
timeseries("Layout shifts per minute",
    "Layout shifts without user input, each minute.",
    [prom(observationsPerMinute("lag_layout_shift_histogram"), "shifts/min")], { unit : "none" });

row("Web Vitals (PageViewVitals)");
const vitals: readonly (readonly [keyof typeof VITAL_THRESHOLDS, string, string, string])[] = [
    ["inp", "INP", "lag_web_vital_inp_histogram", "Interaction to Next Paint"],
    ["cls", "CLS", "lag_web_vital_cls_histogram", "Cumulative Layout Shift"],
    ["lcp", "LCP", "lag_web_vital_lcp_histogram", "Largest Contentful Paint"],
    ["fcp", "FCP", "lag_web_vital_fcp_histogram", "First Contentful Paint"],
    ["ttfb", "TTFB", "lag_web_vital_ttfb_histogram", "Time to First Byte"],
];
const thresholdText = (name: keyof typeof VITAL_THRESHOLDS): string => {
    const { good, poor, unit } = VITAL_THRESHOLDS[name];
    const u = unit === "ms" ? " ms" : "";
    return `Good: ${good}${u} or less. Poor: more than ${poor}${u}.`;
};
for (const [name, label, metric, long] of vitals) {
    stat(`${label} p75 (time range)`,
        `${long}, 75th percentile of the page views in the time range, by navigation type. ${thresholdText(name)}`,
        [promInstant(`histogram_quantile(0.75, sum by (navigation_type) (increase(${selector(metric, NAV)}[$__range])))`, "{{navigation_type}}")],
        { unit : name === "cls" ? "none" : "ms", decimals : name === "cls" ? 3 : 0, thresholds : vitalThresholds(name), graph : false, w : 4, h : 6 });
}
stat("Page views (time range)",
    "Page views that reported LCP in the time range: the sample size of the vitals. The count is approximate, because increase() extrapolates.",
    [promInstant(`histogram_count(sum(increase(${selector("lag_web_vital_lcp_histogram", NAV)}[$__range])))`, "page views")],
    { unit : "none", decimals : 0, graph : false, w : 4, h : 6 });
for (const [name, label, metric, long] of vitals) {
    timeseries(`${label} p75, by navigation type`,
        `${long} p75 of the page views that reported in each interval. The histogram gets one value for each page view, usually when the page is hidden for the first time. ${thresholdText(name)} The dashed lines show the thresholds.`,
        [prom(quantile(0.75, metric, { by : "navigation_type", matchers : [NAV] }), "{{navigation_type}}")],
        { unit : name === "cls" ? "none" : "ms", decimals : name === "cls" ? 3 : undefined, thresholds : vitalThresholds(name), w : name === "inp" || name === "cls" ? 12 : 8 });
}
const vitalEvents = `${events('="browser.web_vital"')} | browser_web_vital_navigation_type=~"$navigation_type"`;
metricTable("Web Vitals p75 from events, by navigation type",
    "From the browser.web_vital events (LogQL unwrap of browser_web_vital_value). A page view sends a new event at each change of a vital, so this p75 includes the earlier values too.",
    [
        lokiInstant(`quantile_over_time(0.75, ${vitalEvents} | keep browser_web_vital_name, browser_web_vital_navigation_type, browser_web_vital_value | unwrap browser_web_vital_value [$__range]) by (browser_web_vital_name, browser_web_vital_navigation_type)`, ""),
        lokiInstant(`sum by (browser_web_vital_name, browser_web_vital_navigation_type) (count_over_time(${vitalEvents} | keep browser_web_vital_name, browser_web_vital_navigation_type [$__range]))`, ""),
    ],
    {
        rename : { "Value #A" : "p75", "Value #B" : "Events", browser_web_vital_name : "Vital", browser_web_vital_navigation_type : "Navigation type" },
        units : { "Value #B" : "none" },
        sortBy : "Events",
    });
timeseries("Web Vitals p75 from events",
    "The p75 of browser_web_vital_value for each vital, from the events in a 5-minute window. CLS uses the right axis.",
    [loki(`quantile_over_time(0.75, ${vitalEvents} | keep browser_web_vital_name, browser_web_vital_value | unwrap browser_web_vital_value [5m]) by (browser_web_vital_name)`, "{{browser_web_vital_name}}")],
    { overrides : [rightAxis("cls", "none", 3)] });

row("Frames (FrameTimingMonitor)");
timeseries("Frames per second, delivered and dropped",
    "Animation frames of all visible page loads, each second. Dropped frames are estimated from long gaps between frames.",
    [prom(`sum by (outcome) (rate(${selector("lag_frames")}[$__rate_interval]))`, "{{outcome}}")], { unit : "none", w : 8, stack : true });
timeseries("Dropped frame ratio",
    "Dropped frames divided by all frames.",
    [prom(`sum(rate(${selector("lag_frames", 'outcome="dropped"')}[$__rate_interval])) / sum(rate(${selector("lag_frames")}[$__rate_interval]))`, "dropped")],
    { unit : "percentunit", w : 8, max : undefined });
timeseries("Frame delta p50 / p95 / p99",
    "The time between two animation frame callbacks. 16.7 ms is 60 frames per second.",
    quantileTargets("lag_frame_delta_histogram"), { w : 8 });

row("Idle time (IdleAvailabilityMonitor)");
timeseries("Idle time remaining p10 / p50 / p90",
    "The idle time that was available when an idle callback ran. Low values show a busy main thread.",
    quantileTargets("lag_idle_time_remaining_histogram", {}, [0.1, 0.5, 0.9]), { w : 6 });
timeseries("Idle gap p50 / p95 / p99",
    "The time between two idle callbacks.",
    quantileTargets("lag_idle_gap_histogram"), { w : 6 });
timeseries("Idle callbacks per minute, by timed_out",
    "Idle callbacks, each minute. A callback that timed out ran because no idle period came in time.",
    [prom(perMinute("lag_idle_callbacks", { by : "timed_out" }), "timed out: {{timed_out}}")], { unit : "none", w : 6, stack : true });
timeseries("Idle callbacks that timed out",
    "Idle callbacks that timed out, divided by all idle callbacks.",
    [prom(`sum(rate(${selector("lag_idle_callbacks", 'timed_out="true"')}[$__rate_interval])) / sum(rate(${selector("lag_idle_callbacks")}[$__rate_interval]))`, "timed out")],
    { unit : "percentunit", w : 6 });

row("Memory (MemoryMonitor)");
timeseries("Used JS heap p50 / p95, by source",
    "The used heap memory of each sample. Modern: performance.measureUserAgentSpecificMemory(). Legacy: performance.memory.",
    quantileTargets("lag_memory_used_bytes_histogram", { by : "source" }, [0.5, 0.95]), { unit : "bytes" });
timeseries("Heap usage ratio p50 / p95",
    "The used heap divided by the heap limit. Only the legacy source supplies the limit.",
    quantileTargets("lag_memory_usage_ratio_histogram", {}, [0.5, 0.95]), { unit : "percentunit" });

row("Compute pressure (ComputePressureMonitor)");
timeseries("Mean pressure state, by source",
    "The mean compute pressure state of the records: 0 nominal, 1 fair, 2 serious, 3 critical.",
    [prom(`histogram_avg(${sumRate("lag_pressure_state_histogram", { by : "source" })})`, "{{source}}")], { unit : "none", max : 3, decimals : 2 });
timeseries("Records at serious or critical pressure, by source",
    "Records with the state serious (2) or critical (3), divided by all records.",
    [prom(`1 - histogram_fraction(-Inf, 1.5, ${sumRate("lag_pressure_state_histogram", { by : "source" })})`, "{{source}}")], { unit : "percentunit" });

row("GC, page lifecycle and timer throttling");
timeseries("GC events per minute",
    "Garbage collections that the GC signal detector saw, each minute, for all page loads.",
    [prom(perMinute("lag_gc_events"), "GC events/min")], { unit : "none", w : 8 });
timeseries("Lifecycle transitions per minute",
    "Page lifecycle transitions, each minute, by the states and the trigger event.",
    [prom(perMinute("lag_lifecycle_transitions", { by : "from, to, trigger" }), "{{from}} → {{to}} ({{trigger}})")], { unit : "none", w : 8, bars : true, legend : "table" });
timeseries("Throttled timer calibrations",
    "Timer calibration rounds that found throttled timers, divided by all rounds. Browsers throttle the timers of hidden pages and of pages in power-saving modes.",
    [prom(`sum(rate(${selector("lag_timer_calibrations", 'throttled="true"')}[$__rate_interval])) / sum(rate(${selector("lag_timer_calibrations")}[$__rate_interval]))`, "throttled")],
    { unit : "percentunit", w : 8 });

row("Browser reports (BrowserReportMonitor)");
timeseries("Browser reports per minute, by type",
    "Reports from the Reporting API: interventions and deprecations.",
    [prom(perMinute("lag_browser_reports", { by : "type" }), "{{type}}")], { unit : "none", bars : true });
eventTable("Recent browser reports (events)",
    "The latest lag.browser_report events.",
    // A Grafana log frame has its own "id" field, so the report id becomes report_id.
    `${events('="lag.browser_report"')} | label_format report_id=id`,
    ["service_name", "type", "report_id", "message", "source_file", "line_number"],
    { w : 12, h : 8, rename : { service_name : "Service", type : "Type", report_id : "ID", message : "Message", source_file : "Source file", line_number : "Line" } });

row("Shared-memory liveness (SharedLivenessMonitor)");
timeseries("Liveness block duration p50 / p95 / p99",
    "The duration of each main-thread block that a worker saw through shared memory. Only cross-origin isolated pages have this monitor.",
    quantileTargets("lag_liveness_block_histogram"));
timeseries("Liveness blocks per minute",
    "Main-thread blocks that the shared-memory watcher saw, each minute.",
    [prom(observationsPerMinute("lag_liveness_block_histogram"), "blocks/min")], { unit : "none" });

row("Events (Loki)");
timeseries("Events per minute, by event name",
    "Lag events in Loki in the minute before each point. event_name is an index label.",
    [loki(`sum by (event_name) (count_over_time(${events('=~".+"')} [1m]))`, "{{event_name}}")], { unit : "none", w : 24, h : 7, interval : "15s" });
pageLoadTable("Page loads",
    "The page loads (SDK instances) with lag events in the time range, with the number of events. Set Session to see the page loads of one session. A click on a page load sets the Page load variable: then each panel and each annotation shows only that page load.");
eventTable("Recent page views and lifecycle transitions",
    "The latest lag.page_view.start and lag.lifecycle.transition events. The annotations Page views and Lifecycle show the same events on the charts. Trace: the trace of the page view (lag.page_view.trace_id). A click on it opens the trace in Tempo. The trace shows the view, and its hangs, stalls, long animation frames and hidden periods, with their real start and end. A view whose span was not sampled has no trace.",
    events('=~"lag.page_view.start|lag.lifecycle.transition"'),
    ["event_name", "navigation_type", "from", "to", "trigger", "lag_page_view_url", "lag_page_view_id", "lag_page_view_trace_id", "lag_page_view_previous_id", "session_id", "service_instance_id"],
    {
        h : 9,
        rename : {
            event_name : "Event", navigation_type : "Navigation", from : "From", to : "To", trigger : "Trigger", lag_page_view_url : "URL",
            lag_page_view_id : "Page view", lag_page_view_trace_id : "Trace", lag_page_view_previous_id : "Previous view", session_id : "Session",
            service_instance_id : "Instance",
        },
        links : { lag_page_view_trace_id : [traceLink("Open the trace of the page view in Tempo")] },
        // The cell shows "Open trace", not the 32 digits of the ID. The link uses the raw value.
        mappings : { lag_page_view_trace_id : [{ type : "regex", options : { pattern : "^[0-9a-f]{32}$", result : { text : "Open trace", index : 0 } } }] },
        widths : { lag_page_view_trace_id : 110 },
    });
eventTable("Recent hangs and stalls",
    "The latest lag.main_thread.hang and lag.stall events. The worker sends the hang start itself (scope @mark1russell7/lag/worker), because the main thread cannot. An abandoned hang comes from the next page of the origin (Source: journal), another open page (peer), or the page itself at its close (self).",
    events('=~"lag.main_thread.hang|lag.stall"'),
    ["service_name", "event_name", "phase", "kind", "duration_ms", "scope_name", "lag_page_view_id", "lag_hang_page_id", "lag_hang_source", "session_id", "service_instance_id"],
    {
        h : 10,
        rename : {
            service_name : "Service", event_name : "Event", phase : "Phase", kind : "Kind", duration_ms : "Duration",
            scope_name : "Sender", lag_page_view_id : "Page view", lag_hang_page_id : "Hung page", lag_hang_source : "Source", session_id : "Session",
            service_instance_id : "Instance",
        },
        units : { duration_ms : "ms" },
    });
eventTable("Recent clock jumps",
    "The latest lag.clock.jump events, with the size of the jump.",
    events('="lag.clock.jump"'),
    ["service_name", "kind", "direction", "magnitude_ms", "skew_ms", "lateness_ms", "lag_page_view_id", "session_id"],
    {
        h : 7,
        rename : { service_name : "Service", kind : "Kind", direction : "Direction", magnitude_ms : "Magnitude", skew_ms : "Skew", lateness_ms : "Lateness", lag_page_view_id : "Page view", session_id : "Session" },
        units : { magnitude_ms : "ms", skew_ms : "ms", lateness_ms : "ms" },
    });

row("Page view traces (Tempo)");
traceTable("Page view traces",
    "The traces of the page views in the time range, from Tempo: one trace for each view. The root span lag.page_view ends when the page is hidden for the first time in the view. The hangs, stalls, long animation frames and hidden periods of the view are spans in it. An abandoned hang is in the trace of the page that hung. A click on a trace ID opens the trace. Select one page load to see only its views.",
    `{ name = "lag.page_view" && resource.service.name =~ "$service_name" && resource.service.instance.id =~ "$instance" }`);

row("Long range (recording rules, all page loads)");
const recorded: readonly (readonly [string, string])[] = [
    ["lag_drift_histogram", "drift"],
    ["lag_macrotask_histogram", "macrotask"],
    ["lag_worker_main_block_histogram", "heartbeat delay"],
    ["lag_loaf_blocking_histogram", "LoAF blocking"],
    ["lag_event_duration_histogram", "event duration"],
    ["lag_frame_delta_histogram", "frame delta"],
];
timeseries("p95 by service (recorded)",
    "From the recording rules service_name:<metric>:p95_rate5m (5-minute windows, evaluated each minute). Use these panels for long time ranges. The rules sum all page loads, thus the Page load variable does not apply here.",
    recorded.map(([metric, label]) => prom(`service_name:${metric}:p95_rate5m{${SERVICE}}`, `{{service_name}} ${label}`)), { legend : "table" });
timeseries("p99 by service (recorded)",
    "From the recording rules service_name:<metric>:p99_rate5m.",
    recorded.map(([metric, label]) => prom(`service_name:${metric}:p99_rate5m{${SERVICE}}`, `{{service_name}} ${label}`)), { legend : "table" });
timeseries("Fleet p95 from recorded rates",
    "The p95 of all selected services, from the recorded native-histogram rates service_name:<metric>:rate5m. A sum of recorded rates is correct; a sum of recorded quantiles is not.",
    recorded.map(([metric, label]) => prom(`histogram_quantile(0.95, sum(service_name:${metric}:rate5m{${SERVICE}}))`, label)));
timeseries("Web Vitals p75 from recorded rates",
    "The p75 of each vital, from the recorded rates service_name_navigation_type:<metric>:rate5m. CLS uses the right axis.",
    vitals.map(([name, label, metric]) => prom(`histogram_quantile(0.75, sum(service_name_navigation_type:${metric}:rate5m{${SERVICE}, ${NAV}}))`, label)),
    { overrides : [rightAxis("CLS", "none", 3)] });

// ---------------------------------------------------------------------------
// Layout and output
// ---------------------------------------------------------------------------

let id = 1;
let x = 0;
let y = 0;
let rowHeight = 0;
const laidOut: Panel[] = [];
for (const panel of panels) {
    const { w = 24, h = 1, ...rest } = panel;
    if (panel.type === "row") {
        if (x > 0) y += rowHeight;
        laidOut.push({ ...rest, id : id++, gridPos : { h : 1, w : 24, x : 0, y } });
        y += 1;
        x = 0;
        rowHeight = 0;
        continue;
    }
    if (x + w > 24) {
        y += rowHeight;
        x = 0;
        rowHeight = 0;
    }
    const targets = (rest.targets ?? []).map((t, i) => ({ refId : String.fromCharCode(65 + i), ...t }));
    laidOut.push({ ...rest, targets, id : id++, gridPos : { h, w, x, y } });
    x += w;
    rowHeight = Math.max(rowHeight, h);
}

const dashboard = {
    uid : "lag-monitor",
    title : "Lag Monitor",
    description : "Main-thread lag of browser pages, from the lag library: native-histogram metrics in Mimir, events in Loki and the traces of the page views in Tempo.",
    tags : ["lag", "performance", "otel", "browser"],
    editable : true,
    graphTooltip : 1,
    schemaVersion : 41,
    version : 1,
    time : { from : "now-1h", to : "now" },
    refresh : "30s",
    timepicker : {},
    timezone : "browser",
    fiscalYearStartMonth : 0,
    liveNow : false,
    links : [],
    annotations : {
        list : [{
            builtIn : 1,
            datasource : { type : "grafana", uid : "-- Grafana --" },
            enable : true,
            hide : true,
            iconColor : "rgba(0, 211, 255, 1)",
            name : "Annotations & Alerts",
            type : "dashboard",
        }, ...ANNOTATIONS],
    },
    templating : {
        list : [
            {
                name : "service_name",
                label : "Service",
                description : "The service.name resource attribute. Mimir promotes it to the service_name label. Loki indexes it.",
                type : "query",
                datasource : MIMIR,
                definition : "label_values(lag_drift_histogram, service_name)",
                query : { qryType : 1, query : "label_values(lag_drift_histogram, service_name)", refId : "PrometheusVariableQueryEditor-VariableQuery" },
                refresh : 2,
                includeAll : true,
                multi : true,
                allValue : ".+",
                current : { selected : true, text : ["All"], value : ["$__all"] },
                sort : 1,
                regex : "",
                options : [],
                hide : 0,
            },
            {
                name : "instance",
                label : "Page load",
                description : "One page load: one SDK instance (service.instance.id, the instance label of Mimir). With one page load, each panel and each annotation shows only that page. The Page loads table sets it.",
                type : "query",
                datasource : MIMIR,
                definition : 'label_values(lag_drift_histogram{service_name=~"$service_name"}, instance)',
                query : { qryType : 1, query : 'label_values(lag_drift_histogram{service_name=~"$service_name"}, instance)', refId : "PrometheusVariableQueryEditor-VariableQuery" },
                refresh : 2,
                includeAll : true,
                multi : false,
                allValue : ".+",
                current : { selected : true, text : ["All"], value : ["$__all"] },
                sort : 1,
                regex : "",
                options : [],
                hide : 0,
            },
            {
                name : "session_id",
                label : "Session",
                description : "The start of a session.id. The Page loads table shows the page loads of the matching sessions.",
                type : "textbox",
                query : "",
                current : { text : "", value : "" },
                hide : 0,
            },
            {
                name : "navigation_type",
                label : "Navigation type",
                description : "How the page view started. Used by the Web Vitals panels.",
                type : "query",
                datasource : MIMIR,
                definition : 'label_values(lag_web_vital_lcp_histogram{service_name=~"$service_name"}, navigation_type)',
                query : { qryType : 1, query : 'label_values(lag_web_vital_lcp_histogram{service_name=~"$service_name"}, navigation_type)', refId : "PrometheusVariableQueryEditor-VariableQuery" },
                refresh : 2,
                includeAll : true,
                multi : true,
                allValue : ".+",
                current : { selected : true, text : ["All"], value : ["$__all"] },
                sort : 1,
                regex : "",
                options : [],
                hide : 0,
            },
        ],
    },
    panels : laidOut,
};

// Every catalog metric must appear in at least one query.
const allExpressions = laidOut.flatMap((p) => (p.targets ?? []).map((t) => t["expr"])).join("\n");
const missing = METRICS.filter(m => !new RegExp(`\\b${m.name}\\b`).test(allExpressions)).map(m => m.name);
if (missing.length > 0) {
    console.error(`Metrics without a panel: ${missing.join(", ")}`);
    process.exit(1);
}

writeFileSync(OUTPUT, `${JSON.stringify(dashboard, null, 2)}\n`);
const panelCount = laidOut.filter(p => p.type !== "row").length;
console.log(`Wrote ${OUTPUT}: ${panelCount} panels in ${laidOut.length - panelCount} rows; all ${METRICS.length} catalog metrics have a panel.`);

if (process.argv.includes("--list")) {
    let currentRow = "";
    for (const panel of laidOut) {
        if (panel.type === "row") {
            currentRow = String(panel["title"]);
            console.log(`\n## ${currentRow}`);
            continue;
        }
        console.log(`- ${String(panel["title"])} [${panel.type}]`);
        for (const t of panel.targets ?? []) console.log(`    ${String(t["refId"])}: ${String(t["expr"] ?? t["query"])}`);
    }
}
