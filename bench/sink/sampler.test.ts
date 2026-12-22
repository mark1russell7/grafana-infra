// The step of measure-sink.yml that samples `docker stats` in the background: node --test bench/sink/sampler.test.ts
// The sampler stops with the step. It holds no output open after the step, and the shell writes no job message.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { random } from "@mark1russell7/rigor-generators";

const WORKFLOW = join(import.meta.dirname, "..", "..", ".github", "workflows", "measure-sink.yml");
const STEP = "- name: Measure the idle phase, then the load";
const folder = mkdtempSync(join(tmpdir(), "sampler-test-"));
after(() => rmSync(folder, { recursive: true, force: true }));

/** This function gives the script of the step, with the values of one cell in place of the expressions of the matrix. */
const stepScript = (): string => {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const step = lines.findIndex((line) => line.trim() === STEP);
  const start = lines.findIndex((line, i) => i > step && line.trim() === "run: |") + 1;
  assert.ok(step >= 0 && start > step, "the workflow has the step with its script");
  const indent = (lines[start] ?? "").search(/\S/u);
  const body: string[] = [];
  for (const line of lines.slice(start)) {
    if (line.trim() !== "" && line.search(/\S/u) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n").replaceAll("${{ matrix.arm }}", "sqlite").replaceAll("${{ matrix.rate }}", "10").replaceAll("${{ matrix.round }}", "1");
};

// The commands of the step, as short programs. `exec` keeps the process id, so a kill of the job stops the sleep itself.
// The sleep of the sampler takes 30 seconds: a sampler that stays keeps the output open longer than the limit of a run.
const bin = join(folder, "bin");
mkdirSync(bin);
const program = (name: string, text: string): void => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(bin, name), 0o755);
};
program("sleep", '[ "$1" = 60 ] && exec /bin/sleep "$IDLE"\nexec /bin/sleep 30');
// The fake `docker stats` gives its format back: one JSON object with the time and the phase of the step.
program("docker", 'echo "$4"');
program("node", 'exit "$LOAD_STATUS"');

let runs = 0;
/** This function starts the script as GitHub Actions starts it, with a limit of 5 seconds. */
const start = (script: string, idle: number, loadStatus = 0) => {
  runs += 1;
  const cwd = join(folder, `run-${runs}`);
  mkdirSync(cwd);
  const file = join(cwd, "step.sh");
  writeFileSync(file, script);
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, OUT: "out", LOAD_SECONDS: "1", IDLE: String(idle), LOAD_STATUS: String(loadStatus) };
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], { cwd, env, encoding: "utf8", timeout: 5000 });
  return { ...result, stats: () => readFileSync(join(cwd, "out", "stats.jsonl"), "utf8") };
};

/** This function changes one line of the sampler, and fails when the script has no such line. */
const change = (script: string, line: string, to: string): string => {
  assert.equal(script.split(line).length, 2, `the script has "${line}" one time`);
  return script.replace(line, () => to);
};
const WAIT = 'sleep 5 & wait "$!"';

test("the step ends with its load, keeps the exit code and writes the samples", () => {
  for (const status of [0, 3]) {
    const run = start(stepScript(), 0.3, status);
    assert.equal(run.error, undefined, "the step ends before the limit: its sampler holds no output open");
    assert.equal(run.status, status);
    assert.equal(run.stderr, "");
    const sample = JSON.parse(run.stats().split("\n")[0] ?? "") as { t: number; phase: string };
    assert.equal(sample.phase, "idle");
    assert.ok(Math.abs(sample.t - Date.now() / 1000) < 60, "the time of a sample is the time of the clock in seconds");
  }
});

test("a stop at any time gives no job message of the shell", () => {
  // The child of the sampler is a builtin, so the sampler starts jobs all the time and the stop comes at a random place.
  const script = change(stepScript(), WAIT, ': & wait "$!"');
  const r = random("the stop of the sampler");
  for (let i = 0; i < 40; i += 1) {
    const idle = Math.round(r.next() * 40) / 1000;
    const run = start(script, idle);
    assert.deepEqual({ i, idle, error: run.error, status: run.status, stdout: run.stdout, stderr: run.stderr }, { i, idle, error: undefined, status: 0, stdout: "", stderr: "" });
  }
});

test("a stop between the start of the sleep and the next command also stops the sleep", () => {
  const script = change(stepScript(), WAIT, `sleep 5 & /bin/sh -c 'kill -TERM "$PPID"'; wait "$!"`);
  const run = start(script, 0.3);
  assert.equal(run.error, undefined, "the step ends before the limit");
  assert.equal(run.status, 0);
  assert.equal(run.stderr, "");
});
