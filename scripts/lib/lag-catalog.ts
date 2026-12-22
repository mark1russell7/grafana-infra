/**
 * A copy of the lag metric, event and span catalog
 * (lag/packages/lag/src/metric-catalog.ts): names, kinds, units and the
 * permitted attribute values. The sample-data, dashboard and verification
 * scripts use it. `node scripts/verify-pipeline.ts --catalog <path>`
 * compares it with the TypeScript catalog.
 */

const LIFECYCLE_STATES = ["active", "passive", "hidden", "frozen", "terminated"];
const LIFECYCLE_TRIGGERS = ["focus", "blur", "visibilitychange", "freeze", "resume", "pagehide", "pageshow"];
const INTERACTION_TYPES = ["pointer", "keyboard", "other"];
const PRESSURE_SOURCES = ["cpu", "thermals", "power", "memory"];

/** The source kinds of the long callbacks (CALLBACK_SOURCE_KINDS of @mark1russell7/lag/async-context). */
export const CALLBACK_SOURCE_KINDS = ["timer", "promise", "event", "await", "observer", "stream", "lock", "frame", "other"];

export const NAVIGATION_TYPES = [
    "navigate", "reload", "back-forward", "back-forward-cache", "prerender", "restore", "soft-navigation",
];

/** One metric of the catalog: its key, its name, its kind, its unit and the permitted values of each attribute. */
export interface MetricDef<K extends string = string> {
    readonly key: K;
    readonly name: string;
    readonly kind: "histogram" | "counter";
    readonly unit: string;
    readonly attributes: Readonly<Record<string, readonly string[]>>;
}

/** One event of the catalog. `optional` lists the attributes that some events of the name do not have. */
export interface EventDef {
    readonly name: string;
    readonly attributes: readonly string[];
    readonly optional?: readonly string[];
}

/** One span of the catalog. `optional` lists the attributes that some spans of the name do not have. */
export interface SpanDef<K extends string = string> {
    readonly key: K;
    readonly name: string;
    readonly attributes: readonly string[];
    readonly optional?: readonly string[];
}

/** One threshold pair of a web vital. */
export interface VitalThreshold {
    readonly good: number;
    readonly poor: number;
    readonly unit: string;
}

function metric<K extends string>(
    key: K,
    name: string,
    kind: MetricDef["kind"],
    unit: string,
    attributes: MetricDef["attributes"] = {},
): MetricDef<K> {
    return { key, name, kind, unit, attributes };
}

/** Every metric of the catalog, in catalog order. */
export const METRICS = [
    metric("drift", "lag_drift_histogram", "histogram", "ms"),
    metric("driftBaseline", "lag_drift_baseline_histogram", "histogram", "ms"),
    metric("macrotask", "lag_macrotask_histogram", "histogram", "ms"),

    metric("samplesDiscarded", "lag_samples_discarded", "counter", "{sample}", { reason : ["hidden", "frozen", "suspend"] }),
    metric("stalls", "lag_stalls", "counter", "{stall}", { kind : ["hang", "suspend"] }),
    metric("stallDuration", "lag_stall_duration_histogram", "histogram", "ms", { kind : ["hang", "suspend"] }),

    metric("workerMainBlock", "lag_worker_main_block_histogram", "histogram", "ms"),
    metric("workerSelfLag", "lag_worker_self_lag_histogram", "histogram", "ms"),
    metric("workerClockOffset", "lag_worker_clock_offset_histogram", "histogram", "ms"),
    metric("hangs", "lag_main_thread_hangs", "counter", "{hang}", { outcome : ["ended", "abandoned"] }),
    metric("hangDuration", "lag_main_thread_hang_duration_histogram", "histogram", "ms", { outcome : ["ended", "abandoned"] }),

    metric("loafBlocking", "lag_loaf_blocking_histogram", "histogram", "ms"),
    metric("loafDuration", "lag_loaf_duration_histogram", "histogram", "ms"),

    metric("eventDuration", "lag_event_duration_histogram", "histogram", "ms", { interaction : INTERACTION_TYPES }),
    metric("eventInputDelay", "lag_event_input_delay_histogram", "histogram", "ms", { interaction : INTERACTION_TYPES }),
    metric("eventProcessing", "lag_event_processing_histogram", "histogram", "ms", { interaction : INTERACTION_TYPES }),
    metric("eventPresentationDelay", "lag_event_presentation_delay_histogram", "histogram", "ms", { interaction : INTERACTION_TYPES }),

    metric("layoutShift", "lag_layout_shift_histogram", "histogram", "1"),

    metric("vitalInp", "lag_web_vital_inp_histogram", "histogram", "ms", { navigation_type : NAVIGATION_TYPES }),
    metric("vitalCls", "lag_web_vital_cls_histogram", "histogram", "1", { navigation_type : NAVIGATION_TYPES }),
    metric("vitalLcp", "lag_web_vital_lcp_histogram", "histogram", "ms", { navigation_type : NAVIGATION_TYPES }),
    metric("vitalFcp", "lag_web_vital_fcp_histogram", "histogram", "ms", { navigation_type : NAVIGATION_TYPES }),
    metric("vitalTtfb", "lag_web_vital_ttfb_histogram", "histogram", "ms", { navigation_type : NAVIGATION_TYPES }),

    metric("frameDelta", "lag_frame_delta_histogram", "histogram", "ms"),
    metric("frames", "lag_frames", "counter", "{frame}", { outcome : ["delivered", "dropped"] }),

    metric("idleTimeRemaining", "lag_idle_time_remaining_histogram", "histogram", "ms"),
    metric("idleGap", "lag_idle_gap_histogram", "histogram", "ms"),
    metric("idleCallbacks", "lag_idle_callbacks", "counter", "{callback}", { timed_out : ["true", "false"] }),

    metric("schedulingMicrotask", "lag_scheduling_microtask_histogram", "histogram", "ms"),
    metric("schedulingMacrotask", "lag_scheduling_macrotask_histogram", "histogram", "ms"),
    metric("schedulingMessageChannel", "lag_scheduling_message_channel_histogram", "histogram", "ms"),

    metric("memoryUsed", "lag_memory_used_bytes_histogram", "histogram", "By", { source : ["modern", "legacy"] }),
    metric("memoryUsage", "lag_memory_usage_ratio_histogram", "histogram", "1"),

    metric("pressureState", "lag_pressure_state_histogram", "histogram", "1", { source : PRESSURE_SOURCES }),

    metric("gcEvents", "lag_gc_events", "counter", "{gc}"),

    metric("lifecycleTransitions", "lag_lifecycle_transitions", "counter", "{transition}", {
        from : LIFECYCLE_STATES,
        to : LIFECYCLE_STATES,
        trigger : LIFECYCLE_TRIGGERS,
    }),

    metric("timerCalibrations", "lag_timer_calibrations", "counter", "{calibration}", { throttled : ["true", "false"] }),

    metric("clockResolution", "lag_clock_resolution_histogram", "histogram", "ms"),
    metric("clockSkew", "lag_clock_skew_histogram", "histogram", "ms"),
    metric("clockJumps", "lag_clock_jumps", "counter", "{jump}", { direction : ["forward", "backward"], kind : ["suspend", "step"] }),

    metric("browserReports", "lag_browser_reports", "counter", "{report}", { type : ["intervention", "deprecation"] }),

    metric("livenessBlock", "lag_liveness_block_histogram", "histogram", "ms"),

    // The add-on @mark1russell7/lag/async-context: only apps that enable it send this metric
    metric("longCallbackDuration", "lag_long_callback_duration_histogram", "histogram", "ms", { source_kind : CALLBACK_SOURCE_KINDS }),
];

/** Metric key to definition. */
export const M = Object.fromEntries(METRICS.map((m) => [m.key, m])) as { readonly [K in (typeof METRICS)[number]["key"]]: MetricDef<K> };

/**
 * Every event of the catalog. Every event also has `lag.page_view.id`.
 * `optional` lists the attributes that some events of a name do not have.
 */
export const EVENTS: readonly EventDef[] = [
    {
        name : "browser.web_vital",
        attributes : [
            "browser.web_vital.name", "browser.web_vital.value", "browser.web_vital.delta", "browser.web_vital.id",
            "browser.web_vital.rating", "browser.web_vital.navigation_type", "lag.page_view.id", "lag.page_view.url",
            "lag.web_vital.*",
        ],
    },
    {
        name : "lag.main_thread.hang",
        attributes : ["phase", "duration_ms", "lag.hang.page_id", "lag.hang.source", "lag.page_view.id"],
        optional : ["lag.hang.page_id", "lag.hang.source"],
    },
    { name : "lag.clock.jump", attributes : ["direction", "kind", "magnitude_ms", "skew_ms", "lateness_ms", "lag.page_view.id"] },
    {
        name : "lag.long_animation_frame",
        attributes : ["duration_ms", "blocking_duration_ms", "script.invoker", "script.invoker_type", "script.source_url", "script.duration_ms", "lag.page_view.id"],
    },
    { name : "lag.browser_report", attributes : ["type", "id", "message", "source_file", "line_number", "lag.page_view.id"] },
    { name : "lag.stall", attributes : ["kind", "duration_ms", "lag.page_view.id"] },
    { name : "lag.lifecycle.transition", attributes : ["from", "to", "trigger", "lag.page_view.id"] },
    {
        // The trace and span IDs are the identity of the span of the view. Only a sampled span gives them.
        name : "lag.page_view.start",
        attributes : ["navigation_type", "lag.page_view.id", "lag.page_view.url", "lag.page_view.previous_id", "lag.page_view.trace_id", "lag.page_view.span_id"],
        optional : ["lag.page_view.url", "lag.page_view.previous_id", "lag.page_view.trace_id", "lag.page_view.span_id"],
    },
    {
        name : "lag.pressure.change",
        attributes : ["source", "state", "previous_state", "lag.page_view.id"],
        optional : ["previous_state"],
    },
    {
        // The add-on @mark1russell7/lag/async-context. The operation comes from a function of the app, thus some events have none.
        name : "lag.long_callback",
        attributes : ["duration_ms", "callback.name", "callback.source", "source_kind", "operation", "lag.page_view.id"],
        optional : ["operation"],
    },
];

/**
 * Every span of the catalog (SPAN_CATALOG), in catalog order. Each page view
 * is a trace: the span lag.page_view is the root, and the other spans are in
 * it. An abandoned hang is in the trace of the page that hung. `optional`
 * lists the attributes that some spans of a name do not have.
 */
export const SPANS = [
    {
        key : "pageView",
        name : "lag.page_view",
        attributes : ["lag.page_view.id", "navigation_type", "lag.page_view.url", "lag.web_vital.*"],
        optional : ["lag.page_view.url"],
    },
    {
        key : "hang",
        name : "lag.main_thread.hang",
        attributes : ["phase", "duration_ms", "lag.hang.page_id", "lag.hang.source"],
        optional : ["lag.hang.page_id", "lag.hang.source"],
    },
    { key : "stall", name : "lag.stall", attributes : ["kind", "duration_ms"] },
    {
        key : "longAnimationFrame",
        name : "lag.long_animation_frame",
        attributes : ["duration_ms", "blocking_duration_ms", "script.invoker", "script.invoker_type", "script.source_url", "script.duration_ms"],
    },
    { key : "hidden", name : "lag.page.hidden", attributes : ["trigger"] },
    { key : "frozen", name : "lag.page.frozen", attributes : ["trigger"] },
    {
        key : "longCallback",
        name : "lag.long_callback",
        attributes : ["duration_ms", "callback.name", "callback.source", "source_kind", "operation"],
        optional : ["operation"],
    },
] as const satisfies readonly SpanDef[];

/** Span key to definition. */
export const S = Object.fromEntries(SPANS.map((s) => [s.key, s])) as unknown as { readonly [K in (typeof SPANS)[number]["key"]]: SpanDef<K> };

/** Good and poor thresholds of the vitals. A value at or below `good` is good; a value above `poor` is poor. */
export const VITAL_THRESHOLDS: { readonly inp: VitalThreshold; readonly cls: VitalThreshold; readonly lcp: VitalThreshold; readonly fcp: VitalThreshold; readonly ttfb: VitalThreshold } = {
    inp : { good : 200, poor : 500, unit : "ms" },
    cls : { good : 0.1, poor : 0.25, unit : "1" },
    lcp : { good : 2_500, poor : 4_000, unit : "ms" },
    fcp : { good : 1_800, poor : 3_000, unit : "ms" },
    ttfb : { good : 800, poor : 1_800, unit : "ms" },
};
