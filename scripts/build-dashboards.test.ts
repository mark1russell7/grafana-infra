// The dashboard builder: the committed dashboard file is what the script writes, and the catalog has a panel for each metric.
// Run it with: node --test scripts/build-dashboards.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EVENTS, METRICS, SPANS } from "./lib/lag-catalog.ts";

const here = import.meta.dirname;
const dashboardFile = join(here, "..", "config", "grafana", "provisioning", "dashboards", "lag-monitor.json");

test("the dashboard file is what build-dashboards.ts writes", () => {
  const committed = readFileSync(dashboardFile, "utf8");
  try {
    execFileSync(process.execPath, [join(here, "build-dashboards.ts")], { stdio: "pipe" });
    assert.equal(readFileSync(dashboardFile, "utf8"), committed, "Run `pnpm dashboards` and commit config/grafana/provisioning/dashboards/lag-monitor.json.");
  } finally {
    // A failed run leaves the committed text in place
    writeFileSync(dashboardFile, committed);
  }
});

test("the dashboard has a panel with a query for each catalog metric", () => {
  const dashboard = JSON.parse(readFileSync(dashboardFile, "utf8")) as { panels: { targets?: { expr?: string }[] }[] };
  const expressions = dashboard.panels.flatMap((panel) => (panel.targets ?? []).map((target) => target.expr ?? "")).join("\n");
  const missing = METRICS.filter((metric) => !new RegExp(`\\b${metric.name}\\b`).test(expressions)).map((metric) => metric.name);
  assert.deepEqual(missing, []);
});

test("the catalog names are unique", () => {
  for (const [kind, names] of [
    ["metric key", METRICS.map((metric) => metric.key)],
    ["metric name", METRICS.map((metric) => metric.name)],
    ["event name", EVENTS.map((event) => event.name)],
    ["span key", SPANS.map((span) => span.key)],
  ] as const) {
    assert.equal(new Set(names).size, names.length, `A ${kind} of the catalog is not unique.`);
  }
});
