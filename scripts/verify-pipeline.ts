#!/usr/bin/env node
/**
 * Verifies the stack end to end after `scripts/send-sample-data.ts`:
 *
 * 1. Alloy, Mimir, Loki and Grafana are ready.
 * 2. The OTLP receiver answers CORS preflights for localhost pages only.
 * 3. Mimir stores every catalog metric under its catalog name (no unit or
 *    _total suffix), histograms as native histograms, with
 *    instance = service.instance.id, the promoted resource labels, and no
 *    session_id label.
 * 4. The recording rules are healthy and have data.
 * 5. Loki has only the index labels service_name and event_name, every
 *    catalog event, the event attributes as structured metadata, and the
 *    worker's own JSON hang report.
 * 5b. The long callbacks of the add-on: the source_kind label of the
 *    histogram has only the values of the closed set, and each
 *    lag.long_callback event has a callback name, a source, a source kind
 *    and 50 ms or more. Some events have an operation, and some do not.
 * 6. Tempo has one trace for each page view of the sample. The root span
 *    lag.page_view has the view ID, and each other span of the trace has
 *    the root as its parent. The abandoned hang is in the trace of the page
 *    that hung, with a link to the view that reported it. The
 *    lag.page_view.start events have the trace ID and the span ID of the view.
 * 7. Grafana loads the Lag Monitor dashboard, and every query of every
 *    panel and every annotation layer returns data through the Grafana
 *    datasource API. Grafana reads the traces from Tempo, and the Loki
 *    datasource links lag_page_view_trace_id to Tempo.
 * 8. With --node-summary (scripts/send-node-service-data.ts): the Node
 *    service of the sample. Tempo has each trace. Each log line in Loki has
 *    the trace ID and the span ID of its request. Mimir has the span metrics
 *    of Alloy for the service, with exemplars that have the trace IDs, and
 *    the counter of the service. No span metric comes from Tempo. Grafana
 *    links trace_id to Tempo, and a span to the logs of its trace.
 * 9. With --sampled-summary, and no other check: a second Node sample, sent
 *    with the tail sampler of Alloy at TRACE_SAMPLE_PERCENT=0. Tempo has each
 *    trace with an error and no other trace. The span metrics count each
 *    request: the connectors of Alloy count the spans before the sampler.
 *
 * Usage:
 *   node scripts/verify-pipeline.ts [--summary sample-summary.json]
 *     [--node-summary node-summary.json]
 *   node scripts/verify-pipeline.ts --sampled-summary node-summary-sampled.json
 *     [--grafana http://localhost:3000] [--user admin --password admin]
 *     [--catalog ../lag/packages/lag/src/metric-catalog.ts]
 *
 * The exit code is 1 if a check fails.
 */

import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { CALLBACK_SOURCE_KINDS, EVENTS, METRICS, SPANS } from "./lib/lag-catalog.ts";
import type { SpanDef } from "./lib/lag-catalog.ts";

// ---------------------------------------------------------------------------
// The shapes of the JSON that this script reads. Each type has only the fields that the checks use.
// ---------------------------------------------------------------------------

type Labels = Record<string, string>;
/** The number of spans for each span name. */
type SpanCounts = Record<string, number>;

/** One view of a page in the summary of the browser sample. */
interface SampleView {
    id: string;
    traceId: string;
    spanId: string;
    navigationType: string;
    spans: SpanCounts;
}
/** One page load in the summary of the browser sample. */
interface SamplePage {
    index: number;
    service: string;
    instanceId: string;
    views: SampleView[];
}
/** A hang that the page did not report, and the view that reported it later. */
interface AbandonedHang {
    pageId: string;
    traceId: string;
    spanId: string;
    viewId: string;
    instanceId: string;
    spans: SpanCounts;
    reporter: { index: number; viewId: string; instanceId: string; traceId: string; spanId: string };
}
/** One hang report that the worker posted. */
interface WorkerReport {
    phase: string;
    status: number;
    allowOrigin: string;
    response: string;
    pageViewId: string;
}
/** The file that `scripts/send-sample-data.ts` writes. */
interface SampleSummary {
    startedAt: string;
    endedAt: string;
    pages: SamplePage[];
    counts: { events: Record<string, number> };
    workerReports: WorkerReport[];
    abandonedHangs?: AbandonedHang[];
}
/** One request of the Node sample. */
interface NodeTrace {
    traceId: string;
    spanId: string;
    line: string;
    failed?: boolean;
}
/** The file that `scripts/send-node-service-data.ts` writes. */
interface NodeSummary {
    service: string;
    startedAt: string;
    endedAt: string;
    requests: number;
    traces: NodeTrace[];
}

/** One series of an instant query of Mimir. */
interface PromSeries {
    metric: Labels;
    value: [number, string];
    histogram?: unknown;
}
interface PromQueryReply {
    status: string;
    data: { result: PromSeries[] };
}
interface PromSeriesReply {
    data?: { __name__: string }[];
}
interface PromMetadataReply {
    data?: Record<string, { type: string; unit?: string }[]>;
}
interface PromRule {
    name: string;
    health: string;
    lastError?: string;
}
interface PromRulesReply {
    data?: { groups?: { name: string; rules: PromRule[] }[] };
}
interface PromExemplar {
    labels?: Labels;
}
interface PromExemplarsReply {
    data?: { exemplars?: PromExemplar[] }[];
}

/** A Loki entry: the time, the line, and the metadata that the flag categorize-labels adds. */
type LokiValue = [string, string, { structuredMetadata?: Labels }?];
interface LokiSeriesReply {
    data?: Labels[];
}
interface LokiValuesReply {
    data?: string[];
}
interface LokiInstantReply {
    data?: { result?: { value?: [number, string] }[] };
}
interface LokiRangeReply {
    status?: string;
    data?: { result?: { values: LokiValue[] }[] };
}

/** An attribute value of OTLP JSON. */
interface OtlpValue {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
}
interface OtlpAttribute {
    key: string;
    value?: OtlpValue;
}
type AttributeValue = string | number | boolean | undefined;
type Attributes = Record<string, AttributeValue>;
interface OtlpSpan {
    name: string;
    spanId: string;
    parentSpanId?: string;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    attributes?: OtlpAttribute[];
    links?: { traceId: string; spanId: string }[];
}
interface OtlpResourceSpans {
    resource?: { attributes?: OtlpAttribute[] };
    scopeSpans?: { scope?: { name?: string }; spans?: OtlpSpan[] }[];
}
interface TempoTraceReply {
    trace?: { resourceSpans?: OtlpResourceSpans[] };
    batches?: OtlpResourceSpans[];
}
/** A span of a trace, in the form that the checks use. */
interface TempoSpan {
    name: string;
    spanId: string;
    parentSpanId: string | undefined;
    startNs: bigint;
    endNs: bigint;
    attributes: Attributes;
    links: { traceId: string; spanId: string }[];
    resource: Attributes;
    scope: string | undefined;
}

interface DashDatasource {
    type?: string;
    uid?: string;
}
/** A panel target has `expr` for Prometheus and Loki, and `query` for Tempo. The script reads the field of the kind of each target. */
interface DashTarget {
    refId: string;
    datasource?: DashDatasource;
    expr: string;
    query: string;
    queryType?: string;
    limit?: number;
    tableType?: string;
    legendFormat?: string;
    maxLines?: number;
    range?: boolean;
    instant?: boolean;
}
interface DashLink {
    internal?: { datasourceUid?: string; query?: { query?: string } };
}
interface DashPanel {
    type: string;
    title: string;
    datasource?: DashDatasource;
    targets: DashTarget[];
    fieldConfig?: { overrides?: { matcher?: { options?: unknown }; properties?: { id: string; value?: DashLink[] }[] }[] };
    transformations?: { id: string; options: { include: { names: string[] } } }[];
}
interface Dashboard {
    title: string;
    schemaVersion: number;
    panels: DashPanel[];
    templating: { list: { name: string; query: string | { query: string }; datasource: { uid: string } }[] };
    annotations: { list: { name: string; builtIn?: number; datasource?: DashDatasource; target: { expr: string } }[] };
}
interface DashboardReply {
    dashboard: Dashboard;
    meta: { provisioned: boolean };
}
interface DatasourceReply {
    jsonData?: {
        derivedFields?: { matcherType?: string; matcherRegex?: string; datasourceUid?: string }[];
        tracesToLogsV2?: { query?: string };
    };
}
/** One query of a Grafana panel, as the datasource API of Grafana reads it. */
interface PanelQuery {
    refId: string;
    datasource: DashDatasource | undefined;
    queryType?: string | undefined;
    query?: string | undefined;
    limit?: number | undefined;
    tableType?: string | undefined;
    expr?: string | undefined;
    legendFormat?: string | undefined;
    maxLines?: number | undefined;
    range?: boolean | undefined;
    instant?: boolean | undefined;
    intervalMs?: number | undefined;
    maxDataPoints?: number | undefined;
}
interface DsFrame {
    schema?: { fields?: { name?: string; type?: string }[] };
    data?: { values?: unknown[][] };
}
interface DsResult {
    error?: string;
    frames?: DsFrame[];
}
interface DsReply {
    results?: Record<string, DsResult>;
}
/** One checked query of a panel. */
interface PanelRow {
    row: string;
    panel: string;
    refId: string;
    ok: boolean;
    frames: number;
    withData: number;
    error: string | undefined;
}

/** All the spans of the catalog, as a list of the plain type (the catalog keeps the literal types of each span). */
const SPAN_DEFS: readonly SpanDef[] = SPANS;

/** The first item of a list. It throws when the list is empty. */
function first<T>(list: readonly T[], what: string): T {
    const item = list[0];
    if (item === undefined) throw new TypeError(`${what}: the list is empty`);
    return item;
}

const { values : args } = parseArgs({
    options : {
        summary : { type : "string" },
        "node-summary" : { type : "string" },
        "sampled-summary" : { type : "string" },
        grafana : { type : "string", default : process.env.GRAFANA_URL ?? `http://localhost:${process.env.GRAFANA_PORT ?? 3000}` },
        user : { type : "string", default : process.env.GF_SECURITY_ADMIN_USER ?? "admin" },
        password : { type : "string", default : process.env.GF_SECURITY_ADMIN_PASSWORD ?? "admin" },
        mimir : { type : "string", default : "http://localhost:9009" },
        loki : { type : "string", default : "http://localhost:3100" },
        tempo : { type : "string", default : "http://localhost:3200" },
        otlp : { type : "string", default : "http://localhost:4318" },
        alloy : { type : "string", default : "http://localhost:12345" },
        catalog : { type : "string" },
        dashboard : { type : "string", default : "lag-monitor" },
        verbose : { type : "boolean", default : false },
    },
});

const summary: SampleSummary | undefined = args.summary ? JSON.parse(readFileSync(args.summary, "utf8")) : undefined;
const nodeSummary: NodeSummary | undefined = args["node-summary"] ? JSON.parse(readFileSync(args["node-summary"], "utf8")) : undefined;
const sampledSummary: NodeSummary | undefined = args["sampled-summary"] ? JSON.parse(readFileSync(args["sampled-summary"], "utf8")) : undefined;
const services = summary ? [...new Set(summary.pages.map(p => p.service))] : undefined;
const serviceRegex = services ? services.join("|") : ".+";
const fromMs = summary ? Date.parse(summary.startedAt) - 60_000 : Date.now() - 30 * 60_000;
/** The longest wait for the recorded panels: two evaluations of a group, and the delay of the ruler. */
const RECORDED_WAIT_MS = 180_000;
// Instant queries (such as "active page loads in the last minute") run at the end of the sample run.
const toMs = summary ? Math.min(Date.now(), Date.parse(summary.endedAt) + 30_000) : Date.now();
const auth = `Basic ${Buffer.from(`${args.user}:${args.password}`).toString("base64")}`;

let failures = 0;
const results: { ok: unknown; message: string }[] = [];
function check(ok: unknown, message: string, detail?: string) {
    results.push({ ok, message });
    if (!ok) failures++;
    console.log(`${ok ? "  ok  " : "  FAIL"} ${message}${detail ? `\n         ${detail}` : ""}`);
}
function info(message: string) {
    console.log(`  info ${message}`);
}
function section(title: string) {
    console.log(`\n== ${title}`);
}

/** The body is the parsed JSON, or the text when the reply is not JSON. The caller gives the type of the body that it expects. */
async function getJson<T>(url: string | URL, init: RequestInit = {}): Promise<{ status: number; body: T; headers: Headers }> {
    const response = await fetch(url, init);
    const text = await response.text();
    try {
        return { status : response.status, body : JSON.parse(text), headers : response.headers };
    } catch {
        return { status : response.status, body : text as unknown as T, headers : response.headers };
    }
}

async function promQuery(query: string, time = Date.now() / 1000): Promise<PromSeries[]> {
    const url = new URL(`${args.mimir}/prometheus/api/v1/query`);
    url.searchParams.set("query", query);
    url.searchParams.set("time", String(time));
    const { body } = await getJson<PromQueryReply>(url);
    if (body.status !== "success") throw new Error(`${query}: ${JSON.stringify(body)}`);
    return body.data.result;
}

async function lokiGet<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${args.loki}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const { body } = await getJson<T>(url, { headers : { "X-Loki-Response-Encoding-Flags" : "categorize-labels" } });
    return body;
}

const nanos = (ms: number) => `${BigInt(Math.floor(ms)) * 1_000_000n}`;

// ---------------------------------------------------------------------------

async function readiness() {
    section("Readiness");
    for (const [name, url, expect] of [
        ["Alloy", `${args.alloy}/-/ready`, "ready"],
        ["Mimir", `${args.mimir}/ready`, "ready"],
        ["Loki", `${args.loki}/ready`, "ready"],
        ["Tempo", `${args.tempo}/ready`, "ready"],
        ["Grafana", `${args.grafana}/api/health`, "ok"],
    ] as [string, string, string][]) {
        try {
            const response = await fetch(url);
            const text = await response.text();
            check(response.ok && text.toLowerCase().includes(expect), `${name} is ready (${url})`);
        } catch (error) {
            check(false, `${name} is ready (${url})`, String(error));
        }
    }
}

async function cors() {
    section("CORS of the OTLP/HTTP receiver");
    const preflight = (origin: string, path: string) => fetch(`${args.otlp}${path}`, {
        method : "OPTIONS",
        headers : { Origin : origin, "Access-Control-Request-Method" : "POST", "Access-Control-Request-Headers" : "content-type" },
    });
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:8080", "https://localhost:3443"]) {
        for (const path of ["/v1/logs", "/v1/metrics"]) {
            const response = await preflight(origin, path);
            const allowOrigin = response.headers.get("access-control-allow-origin");
            const allowHeaders = (response.headers.get("access-control-allow-headers") ?? "").toLowerCase();
            const allowMethods = response.headers.get("access-control-allow-methods") ?? "";
            const credentials = response.headers.get("access-control-allow-credentials");
            check(response.status < 300 && allowOrigin === origin && allowMethods.includes("POST") && allowHeaders.includes("content-type"),
                `preflight ${path} from ${origin}: HTTP ${response.status}, allow-origin ${allowOrigin}, allow-methods ${allowMethods}, allow-headers ${allowHeaders}, allow-credentials ${credentials}`);
        }
    }
    const foreign = await preflight("https://example.com", "/v1/logs");
    check(!foreign.headers.get("access-control-allow-origin"), `preflight from https://example.com gets no Access-Control-Allow-Origin (HTTP ${foreign.status})`);
}

async function mimirMetrics() {
    section("Mimir: metric names, types and labels");
    const sampleServices = `service_name=~"${serviceRegex}"`;
    const window = `${Math.ceil((Date.now() - fromMs) / 60_000) + 1}m`;
    const seriesUrl = new URL(`${args.mimir}/prometheus/api/v1/series`);
    seriesUrl.searchParams.set("match[]", `{__name__=~"lag_.+", ${sampleServices}}`);
    seriesUrl.searchParams.set("start", String(fromMs / 1000));
    seriesUrl.searchParams.set("end", String(Date.now() / 1000));
    const names = new Set(((await getJson<PromSeriesReply>(seriesUrl)).body.data ?? []).map(s => s.__name__));
    for (const metric of METRICS) {
        const series = await promQuery(`last_over_time(${metric.name}{${sampleServices}}[${window}])`);
        const native = series.filter(s => s.histogram).length;
        const suffixed = [...names].filter(n => n !== metric.name && n.startsWith(`${metric.name}_`));
        if (metric.kind === "histogram") {
            check(series.length > 0 && native === series.length && suffixed.length === 0,
                `${metric.name}: ${series.length} series, ${native} native histograms${suffixed.length ? `, also ${suffixed.join(", ")}` : ""}`);
        } else {
            check(series.length > 0 && native === 0 && suffixed.length === 0,
                `${metric.name}: ${series.length} counter series${suffixed.length ? `, also ${suffixed.join(", ")}` : ""}`);
        }
    }
    const extra = [...names].filter(n => !METRICS.some(m => m.name === n));
    check(extra.length === 0, `no other lag_* names from the sample services${extra.length ? `: ${extra.join(", ")}` : ""}`);

    // instance = service.instance.id; promoted resource attributes; no session_id
    const drift = await promQuery(`last_over_time(lag_drift_histogram{${sampleServices}}[${window}])`);
    const instances = new Set(drift.map(s => s.metric.instance));
    if (summary) {
        const expected = summary.pages.map(p => p.instanceId);
        check(expected.every(id => instances.has(id)),
            `instance label = service.instance.id for all ${expected.length} page loads of the summary`,
            expected.filter(id => !instances.has(id)).join(", "));
    } else {
        check(instances.size > 0 && [...instances].every(i => /^[0-9a-f-]{36}$/.test(i ?? "")), `instance labels are UUIDs (${instances.size})`);
    }
    const labels = drift[0] ? Object.keys(drift[0].metric).sort() : [];
    info(`labels of lag_drift_histogram: ${labels.join(", ")}`);
    for (const label of ["job", "instance", "service_name", "service_version", "deployment_environment_name", "browser_platform", "browser_mobile"]) {
        check(labels.includes(label), `label ${label} is present`);
    }
    const sessionSeries = await promQuery(`count(last_over_time({__name__=~"lag_.+", session_id!=""}[${window}]))`);
    check(sessionSeries.length === 0, "no lag_* series has a session_id label");
    const sessionInfo = await promQuery(`count(last_over_time(target_info{job=~"${serviceRegex}", session_id!=""}[${window}]))`);
    check(sessionInfo.length === 0, "target_info of the sample services has no session_id label");
    const otherClients = await promQuery(`count by (job) (target_info{session_id!=""})`);
    if (otherClients.length) {
        info(`other clients put session.id on the resource (target_info{session_id}): ${otherClients.map(r => `${r.metric.job} (${r.value[1]} series)`).join(", ")}`);
    }
    const withoutInstance = await promQuery(`count by (job) (group by (job, __name__) ({__name__=~"lag_.+", instance=""}))`);
    if (withoutInstance.length) {
        info(`other clients send lag_* series without service.instance.id (no instance label): ${withoutInstance.map(r => r.metric.job).join(", ")}`);
    }
    const targetInfo = await promQuery(`target_info{job=~"${serviceRegex}"}`);
    info(`target_info series of the sample services: ${targetInfo.length}; labels: ${targetInfo[0] ? Object.keys(targetInfo[0].metric).sort().join(", ") : "none"}`);
    const metadata = await getJson<PromMetadataReply>(`${args.mimir}/prometheus/api/v1/metadata?metric=lag_drift_histogram`);
    info(`metadata of lag_drift_histogram: ${JSON.stringify(metadata.body.data?.lag_drift_histogram?.map(m => ({ type : m.type, unit : m.unit })))}`);

    // Rejected samples
    const metricsText = await (await fetch(`${args.mimir}/metrics`)).text();
    const discarded = metricsText.split("\n").filter(l => l.startsWith("cortex_discarded_samples_total{") && !l.endsWith(" 0"));
    info(discarded.length ? `cortex_discarded_samples_total (all tenants and sources):\n         ${discarded.join("\n         ")}` : "cortex_discarded_samples_total: no discarded samples");
}

async function recordingRules() {
    section("Mimir ruler: recording rules");
    const { body } = await getJson<PromRulesReply>(`${args.mimir}/prometheus/api/v1/rules`);
    const rules = (body.data?.groups ?? []).flatMap(g => g.rules.map(r => ({ ...r, group : g.name })));
    check(rules.length > 0, `${rules.length} recording rules are loaded`);
    for (const rule of rules) {
        const series = await promQuery(`last_over_time(${rule.name}{service_name=~"${serviceRegex}"}[${Math.ceil((Date.now() - fromMs) / 60_000) + 1}m])`);
        check(rule.health === "ok" && !rule.lastError && series.length > 0,
            `${rule.name}: health ${rule.health}, ${series.length} series${rule.lastError ? `, error ${rule.lastError}` : ""}`);
    }
}

async function lokiEvents() {
    section("Loki: labels, events and the worker path");
    const start = nanos(fromMs);
    const end = nanos(Date.now());
    const series = await lokiGet<LokiSeriesReply>("/loki/api/v1/series", { "match[]" : `{service_name=~"${serviceRegex}"}`, start, end });
    const indexLabels = new Set((series.data ?? []).flatMap(s => Object.keys(s)));
    check([...indexLabels].every(l => l === "service_name" || l === "event_name"),
        `index labels of the sample streams: ${[...indexLabels].sort().join(", ")}`);
    const eventNames = await lokiGet<LokiValuesReply>("/loki/api/v1/label/event_name/values", { start, end, query : `{service_name=~"${serviceRegex}"}` });
    for (const event of EVENTS) {
        check((eventNames.data ?? []).includes(event.name), `event ${event.name} is in Loki`);
    }

    // No event is lost: Loki drops an entry with the same timestamp and line as the previous one.
    // The last records of the sample (the final vitals and transitions of each page at its close) can
    // still be in the batch of Alloy when this check starts. Thus it waits up to 30 s for them.
    if (summary) {
        const rangeS = Math.ceil((toMs - fromMs) / 1000);
        const storedCount = async (name: string) => {
            const result = await lokiGet<LokiInstantReply>("/loki/api/v1/query", {
                query : `sum(count_over_time({service_name=~"${serviceRegex}", event_name="${name}"}[${rangeS}s]))`,
                time : String(toMs / 1000),
            });
            return Number(result.data?.result?.[0]?.value?.[1] ?? 0);
        };
        const deadline = Date.now() + 30_000;
        for (const event of EVENTS) {
            const sent = summary.counts.events[event.name] ?? 0;
            let stored = await storedCount(event.name);
            while (stored < sent && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 2_000));
                stored = await storedCount(event.name);
            }
            check(stored === sent, `${event.name}: Loki has ${stored} of the ${sent} events that the sample sent`);
        }
    }

    // Structured metadata of one event of each name
    for (const event of EVENTS) {
        const result = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", {
            query : `{service_name=~"${serviceRegex}", event_name="${event.name}"}`, start, end, limit : "1",
        });
        const entry = result.data?.result?.[0]?.values?.[0];
        const metadata = entry?.[2]?.structuredMetadata ?? {};
        const expected = event.attributes
            .filter(a => !a.endsWith("*") && !(event.optional ?? []).includes(a))
            .map(a => a.replaceAll(".", "_"));
        const missing = ["service_instance_id", "lag_page_view_id", ...expected].filter(k => !(k in metadata));
        check(entry && missing.length === 0, `${event.name}: structured metadata has the event attributes and service_instance_id`,
            missing.length ? `missing: ${missing.join(", ")}` : undefined);
        if (args.verbose && entry) info(`${event.name}: ${JSON.stringify(metadata)}`);
    }

    // The worker path: a JSON body from encodeOtlpLogs, posted with fetch keepalive
    const worker = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", {
        query : `{service_name=~"${serviceRegex}", event_name="lag.main_thread.hang"} | scope_name="@mark1russell7/lag/worker"`, start, end, limit : "20",
    });
    const workerEntries = (worker.data?.result ?? []).flatMap(s => s.values);
    const phases = workerEntries.map(v => v[2]?.structuredMetadata?.phase).sort();
    check(workerEntries.length > 0, `worker hang reports (scope @mark1russell7/lag/worker) in Loki: ${workerEntries.length}, phases ${phases.join(", ")}, line "${workerEntries[0]?.[1]}"`);
    if (summary) {
        for (const report of summary.workerReports) {
            check(report.status === 200 && report.allowOrigin === "http://localhost:5173",
                `worker POST (${report.phase}): HTTP ${report.status}, Access-Control-Allow-Origin ${report.allowOrigin}, response ${report.response}`);
            const found = workerEntries.some(v => v[2]?.structuredMetadata?.lag_page_view_id === report.pageViewId && v[2]?.structuredMetadata?.phase === report.phase);
            check(found, `worker report (${report.phase}) for page view ${report.pageViewId} is in Loki`);
        }
    }
    // Plain app logs have no event_name label
    const plain = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", { query : `{service_name=~"${serviceRegex}", event_name=""}`, start, end, limit : "5" });
    const plainEntries = (plain.data?.result ?? []).flatMap(s => s.values);
    check(plainEntries.length > 0, `app logs without an event name stay in streams without event_name: ${plainEntries.length} lines, for example "${plainEntries[0]?.[1]}"`);
}

// ---------------------------------------------------------------------------
// The long callbacks of the add-on @mark1russell7/lag/async-context
// ---------------------------------------------------------------------------

async function longCallbacks() {
    section("Long callbacks: the add-on @mark1russell7/lag/async-context");
    const window = `${Math.ceil((Date.now() - fromMs) / 60_000) + 1}m`;
    const series = await promQuery(`count by (source_kind) (last_over_time(lag_long_callback_duration_histogram{service_name=~"${serviceRegex}"}[${window}]))`);
    const kinds = series.map(s => s.metric.source_kind).sort();
    check(kinds.length > 0 && kinds.every(kind => CALLBACK_SOURCE_KINDS.includes(kind ?? "")),
        `lag_long_callback_duration_histogram: source_kind ${kinds.join(", ") || "none"}, each one of the closed set`);

    const result = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", {
        query : `{service_name=~"${serviceRegex}", event_name="lag.long_callback"}`, start : nanos(fromMs), end : nanos(Date.now()), limit : "1000",
    });
    const metadata = (result.data?.result ?? []).flatMap(s => s.values).map(v => v[2]?.structuredMetadata ?? {});
    const wrong = metadata.filter(m => !m.callback_name || !m.callback_source || !CALLBACK_SOURCE_KINDS.includes(m.source_kind ?? "") || !(Number(m.duration_ms) >= 50));
    check(metadata.length > 0 && wrong.length === 0,
        `lag.long_callback: ${metadata.length} events, each with a callback name, a source, a source kind of the set and 50 ms or more`,
        wrong.length > 0 ? JSON.stringify(wrong[0]) : undefined);
    const withOperation = metadata.filter(m => m.operation).length;
    check(withOperation > 0 && withOperation < metadata.length, `lag.long_callback: ${withOperation} of ${metadata.length} events have an operation (optional)`);
}

// ---------------------------------------------------------------------------
// Tempo: one trace for each page view
// ---------------------------------------------------------------------------

/** Tempo gives the IDs in base64, the protobuf JSON form. A hexadecimal ID stays as it is. */
function hexId(id: string) {
    return /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/.test(id) ? id : Buffer.from(id, "base64").toString("hex");
}

/** OTLP JSON attributes as an object. */
function attributeMap(list: OtlpAttribute[] = []): Attributes {
    const valueOf = (v: OtlpValue): AttributeValue => v.stringValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.doubleValue ?? v.boolValue);
    return Object.fromEntries(list.map(a => [a.key, valueOf(a.value ?? {})]));
}

/** The spans of a trace from the Tempo API. The list is empty when Tempo does not have the trace. */
async function tempoSpans(traceId: string): Promise<TempoSpan[]> {
    const { status, body } = await getJson<TempoTraceReply | string>(`${args.tempo}/api/v2/traces/${traceId}`);
    if (status !== 200 || typeof body !== "object") return [];
    return (body.trace?.resourceSpans ?? body.batches ?? []).flatMap(rs => {
        const resource = attributeMap(rs.resource?.attributes);
        return (rs.scopeSpans ?? []).flatMap(ss => (ss.spans ?? []).map(span => ({
            name : span.name,
            spanId : hexId(span.spanId),
            parentSpanId : span.parentSpanId ? hexId(span.parentSpanId) : undefined,
            startNs : BigInt(span.startTimeUnixNano),
            endNs : BigInt(span.endTimeUnixNano),
            attributes : attributeMap(span.attributes),
            links : (span.links ?? []).map(l => ({ traceId : hexId(l.traceId), spanId : hexId(l.spanId) })),
            resource,
            scope : ss.scope?.name,
        })));
    });
}

/**
 * The attribute problems of a span: a catalog attribute that is missing, or
 * an attribute that is not in the catalog. otel-ts adds session.id.
 */
function spanAttributeProblems(span: TempoSpan): string[] {
    const definition = SPAN_DEFS.find(s => s.name === span.name);
    if (!definition) return [`${span.name} is not in the span catalog`];
    const permitted = (key: string) => key === "session.id" || definition.attributes.some(a => a.endsWith("*") ? key.startsWith(a.slice(0, -1)) : a === key);
    const required = definition.attributes.filter(a => !a.endsWith("*") && !(definition.optional ?? []).includes(a));
    return [
        ...required.filter(a => !(a in span.attributes)).map(a => `${span.name}: ${a} is missing`),
        ...Object.keys(span.attributes).filter(k => !permitted(k)).map(k => `${span.name}: ${k} is not in the catalog`),
    ];
}

const countByName = (spans: TempoSpan[]) => {
    const result: SpanCounts = {};
    for (const span of spans) result[span.name] = (result[span.name] ?? 0) + 1;
    return result;
};
const sortedJson = (object: SpanCounts) => JSON.stringify(Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b))));

/**
 * The problems of the trace of one page view: the trace must have one root,
 * the span lag.page_view of the view, from the page load of the view. Each
 * other span must have the root as its parent, and the trace must have the
 * spans of the summary.
 */
function traceProblems(
    spans: TempoSpan[],
    { spanId, viewId, instanceId, expected }: { spanId: string; viewId: string; instanceId: string; expected: SpanCounts },
): string[] {
    const problems: string[] = [];
    const roots = spans.filter(s => !s.parentSpanId);
    const root = roots.length === 1 ? roots[0] : undefined;
    if (!root || root.name !== "lag.page_view") problems.push(`roots: ${roots.map(r => r.name).join(", ") || "none"}`);
    if (root && root.spanId !== spanId) problems.push(`the root is ${root.spanId}, not ${spanId}`);
    if (root && root.attributes["lag.page_view.id"] !== viewId) problems.push(`the root has lag.page_view.id ${root.attributes["lag.page_view.id"]}`);
    if (root && root.resource["service.instance.id"] !== instanceId) problems.push(`the root is from ${root.resource["service.instance.id"]}`);
    if (root && !("lag.web_vital.lcp" in root.attributes)) problems.push("the root has no lag.web_vital.lcp");
    const children = spans.filter(s => s !== root);
    const strays = children.filter(s => s.parentSpanId !== spanId);
    if (strays.length > 0) problems.push(`spans without the root as parent: ${strays.map(s => s.name).join(", ")}`);
    if (sortedJson(countByName(children)) !== sortedJson(expected)) {
        problems.push(`the spans in the root are ${sortedJson(countByName(children))}, not ${sortedJson(expected)}`);
    }
    problems.push(...spans.flatMap(spanAttributeProblems));
    const reversed = spans.filter(s => s.endNs < s.startNs);
    if (reversed.length > 0) problems.push(`spans that end before their start: ${reversed.map(s => s.name).join(", ")}`);
    return problems;
}

async function tempoTraces() {
    section("Tempo: one trace for each page view");
    if (!summary) {
        info("no --summary: the trace checks need the trace IDs of the sample");
        return;
    }
    // The spans of the last views (they end at the close of their page) can still be in the batch of Alloy.
    // Thus the check waits up to 30 s for them.
    const deadline = Date.now() + 30_000;
    const fetchTrace = async (traceId: string, count: number) => {
        let spans = await tempoSpans(traceId);
        while (spans.length < count && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 2_000));
            spans = await tempoSpans(traceId);
        }
        return spans;
    };
    const total = (counts: SpanCounts) => Object.values(counts).reduce((a, b) => a + b, 0);
    const describe = (counts: SpanCounts) => Object.entries(counts).map(([name, n]) => `${n} ${name}`).join(", ") || "no other spans";

    for (const page of summary.pages) {
        for (const [index, view] of page.views.entries()) {
            const spans = await fetchTrace(view.traceId, 1 + total(view.spans));
            const problems = traceProblems(spans, { spanId : view.spanId, viewId : view.id, instanceId : page.instanceId, expected : view.spans });
            check(spans.length > 0 && problems.length === 0,
                `page ${page.index} view ${index} (${view.navigationType}): trace ${view.traceId}, root lag.page_view and ${describe(view.spans)} in it`,
                problems.join("; ") || undefined);
        }
    }

    // An abandoned hang is in the trace of the page that hung, with a link to the view that reported it
    check((summary.abandonedHangs ?? []).length > 0, `the sample has ${(summary.abandonedHangs ?? []).length} abandoned hangs with a trace`);
    for (const hang of summary.abandonedHangs ?? []) {
        const spans = await fetchTrace(hang.traceId, 1 + total(hang.spans));
        const problems = traceProblems(spans, { spanId : hang.spanId, viewId : hang.viewId, instanceId : hang.instanceId, expected : hang.spans });
        check(spans.length > 0 && problems.length === 0,
            `abandoned hang of page ${hang.pageId}: trace ${hang.traceId} of the page that hung, root lag.page_view and ${describe(hang.spans)} in it`,
            problems.join("; ") || undefined);
        const span = spans.find(s => s.name === "lag.main_thread.hang");
        const link = span?.links.find(l => l.traceId === hang.reporter.traceId && l.spanId === hang.reporter.spanId);
        const reporterView = summary.pages.find(p => p.index === hang.reporter.index)?.views.find(v => v.id === hang.reporter.viewId);
        const ok = span && span.attributes.phase === "abandoned" && span.attributes["lag.hang.page_id"] === hang.pageId
            && span.resource["service.instance.id"] === hang.reporter.instanceId && link && reporterView?.spanId === hang.reporter.spanId;
        check(ok,
            `the abandoned hang span (phase ${span?.attributes.phase}, source ${span?.attributes["lag.hang.source"]}) is from the reporting page ${hang.reporter.instanceId}, with a link to its view ${hang.reporter.traceId}/${hang.reporter.spanId}`,
            ok ? undefined : span ? `links: ${JSON.stringify(span.links)}` : "no lag.main_thread.hang span in the trace");
    }

    // The start event of each view has the identity of the span of the view
    const result = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", {
        query : `{service_name=~"${serviceRegex}", event_name="lag.page_view.start"}`, start : nanos(fromMs), end : nanos(Date.now()), limit : "1000",
    });
    const metadata = new Map((result.data?.result ?? []).flatMap(s => s.values).map(v => v[2]?.structuredMetadata ?? {}).map((m): [string | undefined, Labels] => [m.lag_page_view_id, m]));
    const views = summary.pages.flatMap(p => p.views);
    const linked = views.filter(v => metadata.get(v.id)?.lag_page_view_trace_id === v.traceId && metadata.get(v.id)?.lag_page_view_span_id === v.spanId);
    check(linked.length === views.length,
        `lag.page_view.start: ${linked.length} of ${views.length} events have lag_page_view_trace_id and lag_page_view_span_id of their view`);
}

// ---------------------------------------------------------------------------
// Grafana: the dashboard and every panel query
// ---------------------------------------------------------------------------

function substitute(expr: string) {
    return expr
        .replaceAll("$service_name", () => serviceRegex)
        .replaceAll("$navigation_type", ".+")
        .replaceAll("$instance", ".+")
        .replaceAll("${session_id:regex}", "");
}

/** This function tells if each query of a panel has a frame with data. */
function allHaveData(response: { body: DsReply }, queries: PanelQuery[]) {
    return queries.every(query => {
        const result = response.body?.results?.[query.refId];
        return !result?.error && (result?.frames ?? []).some(frameHasData);
    });
}

function frameHasData(frame: DsFrame): boolean {
    const values = frame.data?.values ?? [];
    const fields = frame.schema?.fields ?? [];
    if (values.length === 0) return false;
    // A log frame or a frame of traces: any row. A numeric frame: any non-null number in a value field.
    if (fields.some(f => f.name === "Line" || f.name === "labels" || f.name === "traceID")) return (values[0]?.length ?? 0) > 0;
    return fields.some((f, i) => f.type === "number" && (values[i] ?? []).some(v => v !== null && Number.isFinite(v)));
}

async function grafanaDashboard() {
    section(`Grafana: dashboard ${args.dashboard}`);
    const headers = { Authorization : auth, "Content-Type" : "application/json" };
    const { status, body } = await getJson<DashboardReply>(`${args.grafana}/api/dashboards/uid/${args.dashboard}`, { headers });
    check(status === 200, `GET /api/dashboards/uid/${args.dashboard}: HTTP ${status}`);
    if (status !== 200) return;
    const dashboard = body.dashboard;
    const panels = dashboard.panels.filter(p => p.type !== "row");
    check(true, `"${dashboard.title}" loaded: ${panels.length} panels, ${dashboard.panels.length - panels.length} rows, provisioned ${body.meta.provisioned}, schemaVersion ${dashboard.schemaVersion}`);

    // The variables resolve through the datasource
    for (const variable of dashboard.templating.list) {
        const query = substitute(typeof variable.query === "string" ? variable.query : variable.query.query);
        const match = /label_values\((.+),\s*(\w+)\)$/.exec(query);
        if (!match) continue;
        const url = new URL(`${args.grafana}/api/datasources/proxy/uid/${variable.datasource.uid}/api/v1/label/${match[2]}/values`);
        url.searchParams.set("match[]", match[1] ?? "");
        url.searchParams.set("start", String(Math.floor(fromMs / 1000)));
        const values = await getJson<LokiValuesReply>(url, { headers });
        check(values.status === 200 && (values.body.data?.length ?? 0) > 0, `variable $${variable.name}: ${JSON.stringify(values.body.data)}`);
    }

    let current = "";
    const rows: PanelRow[] = [];
    const dashboardStart = Date.now();
    let recordedDeadline: number | undefined;
    for (const panel of dashboard.panels) {
        if (panel.type === "row") {
            current = panel.title;
            continue;
        }
        const queries = panel.targets.map((t): PanelQuery => {
            const datasource = t.datasource ?? panel.datasource;
            // A TraceQL search: the same query fields as the Tempo query editor
            if (datasource?.type === "tempo") {
                return { refId : t.refId, datasource, queryType : t.queryType, query : substitute(t.query), limit : t.limit, tableType : t.tableType };
            }
            return {
                refId : t.refId,
                datasource,
                expr : substitute(t.expr),
                legendFormat : t.legendFormat,
                ...(datasource?.type === "loki"
                    ? { queryType : t.queryType ?? "range", maxLines : t.maxLines ?? 100 }
                    : { range : t.range !== false, instant : t.instant === true }),
                intervalMs : 15_000,
                maxDataPoints : 300,
            };
        });
        const read = (to: number) => getJson<DsReply>(`${args.grafana}/api/ds/query`, {
            method : "POST",
            headers,
            body : JSON.stringify({ queries, from : String(fromMs), to : String(to) }),
        });
        let response = await read(toMs);
        if (current.includes("recording rules")) {
            // The ruler evaluates each group once a minute, so a recorded series can start after the last sample.
            recordedDeadline ??= Date.now() + RECORDED_WAIT_MS;
            while (!allHaveData(response, queries) && Date.now() < recordedDeadline) {
                await new Promise(resolve => setTimeout(resolve, 5_000));
                response = await read(Date.now());
            }
        }
        for (const query of queries) {
            const result = response.body?.results?.[query.refId];
            const frames = result?.frames ?? [];
            const withData = frames.filter(frameHasData).length;
            const ok = !result?.error && withData > 0;
            rows.push({ row : current, panel : panel.title, refId : query.refId, ok, frames : frames.length, withData, error : result?.error });
            check(ok, `[${current}] ${panel.title} / ${query.refId}: ${result?.error ? `ERROR ${result.error}` : `${withData} of ${frames.length} frames with data`}`,
                ok && !args.verbose ? undefined : query.expr ?? query.query);
        }
    }
    const good = rows.filter(r => r.ok).length;
    info(`${good} of ${rows.length} panel queries returned data, in ${Math.round((Date.now() - dashboardStart) / 1000)} s`);

    // Each annotation layer finds events, and each event line has the fields of its templates
    for (const layer of dashboard.annotations.list.filter(a => !a.builtIn)) {
        const query = { refId : "Anno", datasource : layer.datasource, expr : substitute(layer.target.expr), queryType : "range", maxLines : 100 };
        const response = await getJson<DsReply>(`${args.grafana}/api/ds/query`, {
            method : "POST",
            headers,
            body : JSON.stringify({ queries : [query], from : String(fromMs), to : String(toMs) }),
        });
        const result = response.body?.results?.Anno;
        const frames = result?.frames ?? [];
        const withData = frames.filter(frameHasData).length;
        check(!result?.error && withData > 0, `annotation "${layer.name}": ${result?.error ? `ERROR ${result.error}` : `${withData} of ${frames.length} frames with data`}`,
            args.verbose ? query.expr : undefined);
    }
    await grafanaTraceLinks(dashboard, headers);
}

/** Grafana reads the traces from Tempo, and the links from the events to the traces are in place. */
async function grafanaTraceLinks(dashboard: Dashboard, headers: Record<string, string>) {
    section("Grafana: the traces and the links to them");
    // A trace by its ID, as Explore and the trace links read it (the query type traceId of the backend)
    const samples: { label: string; traceId: string; spans: SpanCounts }[] = summary ? [
        ...summary.pages.slice(0, 2).map(page => ({ label : `page ${page.index}, first view`, traceId : first(page.views, `page ${page.index}`).traceId, spans : first(page.views, `page ${page.index}`).spans })),
        ...(summary.abandonedHangs ?? []).map(hang => ({ label : "abandoned hang", traceId : hang.traceId, spans : hang.spans })),
    ] : [];
    for (const sample of samples) {
        const expected = 1 + Object.values(sample.spans).reduce((a, b) => a + b, 0);
        const response = await getJson<DsReply>(`${args.grafana}/api/ds/query`, {
            method : "POST",
            headers,
            body : JSON.stringify({ queries : [{ refId : "T", datasource : { type : "tempo", uid : "tempo" }, queryType : "traceId", query : sample.traceId }], from : String(fromMs), to : String(toMs) }),
        });
        const result = response.body?.results?.T;
        const rows = result?.frames?.[0]?.data?.values?.[0]?.length ?? 0;
        check(!result?.error && rows === expected, `Grafana reads the trace ${sample.traceId} (${sample.label}) from Tempo: ${rows} of ${expected} spans`, result?.error);
    }

    // Explore shows a link to the trace on each lag.page_view.start event
    const loki = await getJson<DatasourceReply>(`${args.grafana}/api/datasources/uid/loki`, { headers });
    const field = loki.body?.jsonData?.derivedFields?.find(f => f.matcherType === "label" && f.matcherRegex === "lag_page_view_trace_id");
    check(field?.datasourceUid === "tempo", `the Loki datasource has a derived field from lag_page_view_trace_id to Tempo: ${JSON.stringify(field)}`);

    // The Trace column of the page views opens the trace in Tempo
    const panel = dashboard.panels.find(p => p.title === "Recent page views and lifecycle transitions");
    const override = panel?.fieldConfig?.overrides?.find(o => o.matcher?.options === "Trace");
    const link = override?.properties?.find(p => p.id === "links")?.value?.[0];
    check(panel?.transformations?.some(t => t.id === "filterFieldsByName" && t.options.include.names.includes("lag_page_view_trace_id"))
        && link?.internal?.datasourceUid === "tempo" && link.internal.query?.query === "${__value.raw}",
    `the Trace column of "${panel?.title}" has an internal link to Tempo: ${JSON.stringify(link?.internal?.query)}`);
}

// ---------------------------------------------------------------------------
// The Node service of the sample (C9 of otel-ts)
// ---------------------------------------------------------------------------

/** Poll `read` until `done` holds for its value, or until `ms` ends. It gives the last value. */
async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, ms: number): Promise<T> {
    const deadline = Date.now() + ms;
    let value = await read();
    while (!done(value) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 3_000));
        value = await read();
    }
    return value;
}

async function nodeService(headers: Record<string, string>, nodeSummary: NodeSummary) {
    const service = nodeSummary.service;
    section(`The Node service ${service}: traces, logs, span metrics and exemplars`);
    const start = nanos(Date.parse(nodeSummary.startedAt) - 60_000);
    const end = nanos(Date.parse(nodeSummary.endedAt) + 120_000);
    const traceIds = new Set(nodeSummary.traces.map(t => t.traceId));

    // Tempo: each trace, with the server span and the query span, in the service
    let incomplete: string[] = [];
    for (const sent of nodeSummary.traces) {
        const spans = await poll(() => tempoSpans(sent.traceId), list => list.length >= 2, 30_000);
        const server = spans.find(span => span.spanId === sent.spanId);
        const query = spans.find(span => span.name === "db.query");
        if (!server || server.resource["service.name"] !== service || query?.parentSpanId !== sent.spanId) incomplete.push(sent.traceId);
    }
    check(incomplete.length === 0, `Tempo has the ${nodeSummary.traces.length} traces of ${service}, each with GET /orders and its child db.query`,
        incomplete.length ? `not complete: ${incomplete.join(", ")}` : undefined);

    // Loki: each line has the trace ID and the span ID of its request (the link from a log line to its trace)
    const entriesOf = (result: LokiRangeReply) => (result.data?.result ?? []).flatMap(stream => stream.values);
    const read = () => lokiGet<LokiRangeReply>("/loki/api/v1/query_range", { query : `{service_name="${service}"}`, start, end, limit : "500" });
    const entries = entriesOf(await poll(read, result => entriesOf(result).length >= nodeSummary.traces.length, 60_000));
    const unmatched = nodeSummary.traces.filter(sent => !entries.some(([, line, meta]) =>
        line === sent.line && meta?.structuredMetadata?.trace_id === sent.traceId && meta?.structuredMetadata?.span_id === sent.spanId));
    check(unmatched.length === 0, `Loki has the ${nodeSummary.traces.length} log lines of ${service}, each with the trace_id and the span_id of its request`,
        unmatched.length ? `missing or without the ids: ${unmatched.map(t => t.line).join(", ")}; for example ${JSON.stringify(entries[0])}` : undefined);
    const lookup = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", { query : `{service_name="${service}"} | trace_id="${first(nodeSummary.traces, service).traceId}"`, start, end, limit : "10" });
    check(entriesOf(lookup).length === 1, `LogQL finds the line of one trace with | trace_id="...": ${entriesOf(lookup).length} line`);

    // Mimir: the span metrics of Alloy, with exemplars that have the trace IDs (the link from a metric to its traces)
    const total = (result: PromSeries[]) => Number(result[0]?.value?.[1] ?? 0);
    const calls = await poll(() => promQuery(`sum(traces_spanmetrics_calls_total{service="${service}"})`), result => total(result) > 0, 120_000);
    check(total(calls) > 0, `Mimir has the span metrics of Alloy for ${service}: traces_spanmetrics_calls_total = ${total(calls)}`);
    // The metrics generator of Tempo labelled its series with source="tempo". Alloy counts before its tail sampler, Tempo after it.
    const fromTempo = await promQuery(`count({__name__=~"traces_spanmetrics_.+|traces_service_graph_.+", source="tempo"})`);
    check(total(fromTempo) === 0, `no span metric comes from Tempo: ${total(fromTempo)} series with source="tempo"`);
    const labels = await promQuery(`traces_spanmetrics_calls_total{service="${service}"}`);
    const perPageLoad = labels.filter(series => series.metric?.instance !== undefined);
    check(labels.length > 0 && perPageLoad.length === 0, `the span metrics of ${service} have no instance label: ${labels.length} series, ${perPageLoad.length} with an instance`,
        perPageLoad.length ? JSON.stringify(perPageLoad[0]?.metric) : undefined);
    const errors = await promQuery(`sum(traces_spanmetrics_calls_total{service="${service}", status_code="STATUS_CODE_ERROR"})`);
    check(total(errors) > 0, `the span metrics count the failed request: ${total(errors)} calls with STATUS_CODE_ERROR`);
    const exemplarsOf = async () => {
        const url = new URL(`${args.mimir}/prometheus/api/v1/query_exemplars`);
        url.searchParams.set("query", `traces_spanmetrics_latency_bucket{service="${service}"}`);
        url.searchParams.set("start", String(Date.parse(nodeSummary.startedAt) / 1000 - 60));
        url.searchParams.set("end", String(Date.now() / 1000 + 60));
        const { body } = await getJson<PromExemplarsReply>(url);
        return (Array.isArray(body?.data) ? body.data : []).flatMap(series => series.exemplars ?? []);
    };
    const exemplars = await poll(exemplarsOf, list => list.length > 0, 60_000);
    const linked = exemplars.filter(e => traceIds.has(e.labels?.traceID ?? e.labels?.trace_id ?? ""));
    check(linked.length > 0, `Mimir keeps the exemplars of the span metrics: ${exemplars.length} exemplars, ${linked.length} with a trace ID of the sample`,
        exemplars.length ? `for example ${JSON.stringify(exemplars[0])}` : "max_global_exemplars_per_user must be above 0 (config/mimir/mimir.yaml)");

    // Mimir: the counter of the service, with service_name from the promoted resource attribute
    const counter = await poll(() => promQuery(`sum({__name__=~"sample_node_requests(_total)?", service_name="${service}"})`), result => total(result) >= nodeSummary.requests, 60_000);
    check(total(counter) === nodeSummary.requests, `Mimir has the counter sample_node_requests of ${service}: ${total(counter)} of ${nodeSummary.requests}`);

    // Grafana: a log line opens its trace, and a span opens the logs of its trace
    const loki = await getJson<DatasourceReply>(`${args.grafana}/api/datasources/uid/loki`, { headers });
    const field = loki.body?.jsonData?.derivedFields?.find(f => f.matcherType === "label" && f.matcherRegex === "trace_id");
    check(field?.datasourceUid === "tempo", `the Loki datasource has a derived field from trace_id to Tempo: ${JSON.stringify(field)}`);
    const tempo = await getJson<DatasourceReply>(`${args.grafana}/api/datasources/uid/tempo`, { headers });
    const logsQuery = tempo.body?.jsonData?.tracesToLogsV2?.query ?? "";
    check(logsQuery.includes("trace_id=") && logsQuery.includes("service_instance_id="), `"Logs for this span" finds the lines of the trace and the lag events of the page load: ${logsQuery}`);
    // The query as Grafana fills it for a span of the sample, which has no service.instance.id: Loki must parse it, and it gives only the line of the trace
    const sent = first(nodeSummary.traces, service);
    const filled = logsQuery
        .replaceAll('${__span.tags["service.name"]}', () => service)
        .replaceAll("${__trace.traceId}", () => sent.traceId)
        .replaceAll('${__span.tags["service.instance.id"]}', "");
    const forSpan = await lokiGet<LokiRangeReply>("/loki/api/v1/query_range", { query : filled, start, end, limit : "10" });
    const lines = entriesOf(forSpan).map(([, line]) => line);
    check(forSpan.status === "success" && lines.length === 1 && lines[0] === sent.line, `"Logs for this span" of a span of ${service} gives only the line of its trace: ${JSON.stringify(lines)}`,
        forSpan.status === "success" ? undefined : JSON.stringify(forSpan));
}

/** The checks of a Node sample sent with the tail sampler at TRACE_SAMPLE_PERCENT=0 */
async function sampledService(sampledSummary: NodeSummary) {
    const service = sampledSummary.service;
    const failed = sampledSummary.traces.filter(t => t.failed);
    const others = sampledSummary.traces.filter(t => !t.failed);
    section(`The tail sampler of Alloy at TRACE_SAMPLE_PERCENT=0: ${service}`);
    const total = (result: PromSeries[]) => Number(result[0]?.value?.[1] ?? 0);

    // The span metrics count each request, also the requests of the traces that the sampler drops
    const requests = `sum(traces_spanmetrics_calls_total{service="${service}", span_name="GET /orders"})`;
    const counted = await poll(() => promQuery(requests), result => total(result) >= sampledSummary.requests, 120_000);
    check(total(counted) === sampledSummary.requests,
        `the span metrics count each request of ${service}, before the sampler: ${total(counted)} of ${sampledSummary.requests}`);
    const errors = await promQuery(`sum(traces_spanmetrics_calls_total{service="${service}", span_name="GET /orders", status_code="STATUS_CODE_ERROR"})`);
    check(total(errors) === failed.length, `the span metrics count the failed requests: ${total(errors)} of ${failed.length}`);

    // Tempo: the sampler keeps each trace with an error
    const missing = [];
    for (const sent of failed) {
        const spans = await poll(() => tempoSpans(sent.traceId), list => list.length >= 2, 60_000);
        if (spans.length < 2) missing.push(sent.traceId);
    }
    check(missing.length === 0, `Tempo has the ${failed.length} traces with an error`, missing.length ? `missing: ${missing.join(", ")}` : undefined);

    // Tempo: the sampler drops the other traces. The sender exports all the spans at its stop, so the
    // sampler decides on each trace at about the same time. The wait gives the batch and Tempo some time.
    await new Promise(resolve => setTimeout(resolve, 10_000));
    const kept = [];
    for (const sent of others) if ((await tempoSpans(sent.traceId)).length > 0) kept.push(sent.traceId);
    check(kept.length === 0, `Tempo has none of the ${others.length} traces with no error: the sampler dropped ${others.length - kept.length}`,
        kept.length ? `kept: ${kept.join(", ")}` : undefined);
}

// ---------------------------------------------------------------------------
// Optional: compare the catalog copy with the TypeScript catalog
// ---------------------------------------------------------------------------

function compareCatalog(path: string) {
    section(`Catalog copy against ${path}`);
    const source = readFileSync(path, "utf8");
    const found: { name: string; kind: string; unit: string; keys: string[] }[] = [];
    const re = /metric\(\s*"(\w+)",\s*"(\w+)",\s*"([^"]*)",/g;
    let m;
    while ((m = re.exec(source)) !== null) {
        // The attribute object is the last {...} before the closing parenthesis of this call.
        let depth = 1;
        let i = re.lastIndex;
        let inString = false;
        for (; i < source.length && depth > 0; i++) {
            const c = source[i];
            if (c === '"' && source[i - 1] !== "\\") inString = !inString;
            if (inString) continue;
            if (c === "(") depth++;
            if (c === ")") depth--;
        }
        // Without string literals, the attribute object is the last {...} of the call.
        const call = source.slice(re.lastIndex, i).replace(/"(?:[^"\\]|\\.)*"/g, '""');
        const objectStart = call.lastIndexOf("{");
        const keys = objectStart >= 0 ? [...call.slice(objectStart).matchAll(/(\w+)\s*:/g)].map(k => k[1] ?? "") : [];
        found.push({ name : m[1] ?? "", kind : m[2] ?? "", unit : m[3] ?? "", keys : keys.sort() });
    }
    for (const metric of METRICS) {
        const ts = found.find(f => f.name === metric.name);
        const keys = Object.keys(metric.attributes).sort();
        check(ts && ts.kind === metric.kind && ts.unit === metric.unit && JSON.stringify(ts.keys) === JSON.stringify(keys),
            `${metric.name}: ${ts ? `${ts.kind} ${ts.unit} [${ts.keys.join(", ")}]` : "missing in the TypeScript catalog"}`);
    }
    for (const ts of found.filter(f => !METRICS.some(m => m.name === f.name))) {
        check(false, `${ts.name} is in the TypeScript catalog but not in scripts/lib/lag-catalog.ts`);
    }
    // Events and spans can have the same name: the spans are in the part from `export const SPANS`.
    const spansAt = source.indexOf("export const SPANS");
    const eventSource = spansAt >= 0 ? source.slice(0, spansAt) : source;
    const spanSource = spansAt >= 0 ? source.slice(spansAt) : "";
    const attributesOf = (text: string, name: string): string[] | undefined => {
        const block = new RegExp(`name\\s*:\\s*"${name.replaceAll(".", "\\.")}"[\\s\\S]*?attributes\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(text);
        return block ? [...(block[1] ?? "").matchAll(/"([^"]+)"/g)].map(a => a[1] ?? "") : undefined;
    };
    for (const event of EVENTS) {
        const attributes = attributesOf(eventSource, event.name);
        check(attributes && JSON.stringify(attributes) === JSON.stringify(event.attributes), `event ${event.name}: [${(attributes ?? []).join(", ")}]`);
    }
    check(spansAt >= 0, "the TypeScript catalog has SPANS");
    const spanNames = [...spanSource.matchAll(/name\s*:\s*"([^"]+)"/g)].map(m => m[1]);
    for (const span of SPANS) {
        const attributes = attributesOf(spanSource, span.name);
        check(attributes && JSON.stringify(attributes) === JSON.stringify(span.attributes), `span ${span.name}: [${(attributes ?? []).join(", ")}]`);
    }
    for (const name of spanNames.filter(n => !SPANS.some(s => s.name === n))) {
        check(false, `span ${name} is in the TypeScript catalog but not in scripts/lib/lag-catalog.ts`);
    }
}

// ---------------------------------------------------------------------------

if (sampledSummary) {
    // A second run, after the first one, with Alloy at TRACE_SAMPLE_PERCENT=0
    await readiness();
    await sampledService(sampledSummary);
} else {
    if (args.catalog) compareCatalog(args.catalog);
    await readiness();
    await cors();
    await mimirMetrics();
    await recordingRules();
    await lokiEvents();
    await longCallbacks();
    await tempoTraces();
    await grafanaDashboard();
    if (nodeSummary) await nodeService({ Authorization : auth }, nodeSummary);
}

console.log(`\n${failures === 0 ? "All checks passed" : `${failures} checks failed`} (${results.length} checks).`);
process.exitCode = failures === 0 ? 0 : 1;
