// k6 load test: POST /v1/notifications ramping up to PEAK_RPS.
// Every request uses a NEW Idempotency-Key, so every request is a real new notification.
//
// Run (see load-tests/README.md):
//   k6 run -e PEAK_RPS=5800 load-tests/accept-peak.js
// Needs RELAY_DEV_API_KEY in the environment (k6 does not read .env).
import http from "k6/http";
import { check } from "k6";
import exec from "k6/execution";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3200";
const API_KEY = __ENV.RELAY_DEV_API_KEY;
// Design peak from DESIGN.md section 2.1: 50M/day -> ~580/s average, x10 at peak.
const PEAK_RPS = Number(__ENV.PEAK_RPS || 5800);
const SUMMARY_FILE = __ENV.SUMMARY_FILE || "load-tests/results/summary.json";
const RUN_ID = __ENV.RUN_ID || String(Date.now());

if (!API_KEY) throw new Error("Set RELAY_DEV_API_KEY in the environment (see load-tests/README.md).");

// Stages: warm-up, ramp, hold, ramp-down. "target" = requests per second.
const STAGES = [
  { duration: "30s", target: 50 }, // warm-up
  { duration: "120s", target: PEAK_RPS }, // ramp
  { duration: "30s", target: PEAK_RPS }, // hold at peak
  { duration: "20s", target: 0 }, // ramp-down
];

// Load bands: every request is tagged with the target rate at the moment it was sent,
// so the summary shows latency PER LOAD LEVEL and we can see where it starts to climb.
const BANDS = [
  { name: "warmup", max: 50 },
  { name: "to500", max: 500 },
  { name: "500-1000", max: 1000 },
  { name: "1000-2000", max: 2000 },
  { name: "2000-3500", max: 3500 },
  { name: "3500-peak", max: Infinity },
];

const seconds = (d) => Number(d.replace("s", ""));

/** The arrival rate k6 is aiming for at `t` seconds (same straight-line ramps as the executor). */
function targetAt(t) {
  let start = 0;
  let from = 50;
  for (const stage of STAGES) {
    const length = seconds(stage.duration);
    if (t < start + length) return from + ((stage.target - from) * (t - start)) / length;
    start += length;
    from = stage.target;
  }
  return 0;
}

function bandAt(t) {
  const holdStart = seconds(STAGES[0].duration) + seconds(STAGES[1].duration);
  const holdEnd = holdStart + seconds(STAGES[2].duration);
  if (t >= holdEnd) return "rampdown";
  if (t >= holdStart) return "hold";
  if (t < seconds(STAGES[0].duration)) return "warmup";
  const target = targetAt(t);
  return BANDS.find((b) => target <= b.max).name;
}

const bandNames = [...BANDS.map((b) => b.name), "hold", "rampdown", "constant"];

// MODE=constant: a steady RATE for DURATION, for diagnosing one load level at a time.
const CONSTANT = __ENV.MODE === "constant";
const RAMP_SCENARIO = {
  executor: "ramping-arrival-rate", // sends at the target rate, whatever the server's speed
  startRate: 50,
  timeUnit: "1s",
  preAllocatedVUs: 300,
  maxVUs: 3000,
  stages: STAGES,
};
const CONSTANT_SCENARIO = {
  executor: "constant-arrival-rate",
  rate: Number(__ENV.RATE || 300),
  timeUnit: "1s",
  duration: __ENV.DURATION || "45s",
  preAllocatedVUs: 200,
  maxVUs: 2000,
};

export const options = {
  scenarios: { accept: CONSTANT ? CONSTANT_SCENARIO : RAMP_SCENARIO },
  thresholds: {
    // Design targets (DESIGN.md 1.2). A FAIL here means the target was missed.
    http_req_failed: ["rate<0.01"], // under 1% errors
    http_req_duration: ["p(95)<200"], // 95% accepted within 200 ms
    checks: ["rate>0.99"], // 202 Accepted with an id
    // k6 could not start a request on time because every virtual user was still
    // waiting for a slow response: the server could not keep up with the arrival rate.
    dropped_iterations: ["count<1"],
    // Per-band submetrics. The limits are deliberately loose: they are here only so k6
    // reports latency and request counts for each band in the summary.
    ...Object.fromEntries(bandNames.map((b) => [`http_req_duration{band:${b}}`, ["p(99)<600000"]])),
    ...Object.fromEntries(bandNames.map((b) => [`http_reqs{band:${b}}`, ["count>=0"]])),
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
};

export default function () {
  const t = exec.instance.currentTestRunDuration / 1000;
  const n = exec.scenario.iterationInTest;
  // Users without quiet hours (n % 10 === 3 has them in the seed), so delivery never waits for morning.
  let user = (n % 1000) + 1;
  if (user % 10 === 3) user += 1;
  const res = http.post(
    `${BASE_URL}/v1/notifications`,
    JSON.stringify({ userId: `user-${String(user).padStart(4, "0")}`, title: "Load test", body: `Message ${n}` }),
    {
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${API_KEY}`,
        "idempotency-key": `load-${RUN_ID}-${n}`,
      },
      tags: { band: CONSTANT ? "constant" : bandAt(t) },
      timeout: "10s",
    },
  );
  check(res, { "202 accepted": (r) => r.status === 202 });
}

const ms = (v) => (v === undefined ? "-" : `${v.toFixed(1)} ms`);

export function handleSummary(data) {
  const m = data.metrics;
  const duration = data.state.testRunDurationMs / 1000;
  const lines = [
    `k6 accept-peak: PEAK_RPS=${PEAK_RPS}, run ${RUN_ID}, ${duration.toFixed(0)} s`,
    `requests ${m.http_reqs.values.count} (${m.http_reqs.values.rate.toFixed(1)}/s average), dropped (not sent on time) ${m.dropped_iterations ? m.dropped_iterations.values.count : 0}`,
    `errors ${(m.http_req_failed.values.rate * 100).toFixed(2)}%, checks passed ${(m.checks.values.rate * 100).toFixed(2)}%`,
    `latency p50 ${ms(m.http_req_duration.values.med)} p95 ${ms(m.http_req_duration.values["p(95)"])} p99 ${ms(m.http_req_duration.values["p(99)"])} max ${ms(m.http_req_duration.values.max)}`,
    "per band (target rate when sent): requests, p50 / p95 / p99",
    ...bandNames.map((b) => {
      const d = m[`http_req_duration{band:${b}}`];
      const c = m[`http_reqs{band:${b}}`];
      return `  ${b.padEnd(10)} ${String(c ? c.values.count : 0).padStart(7)}  ${ms(d && d.values.med)} / ${ms(d && d.values["p(95)"])} / ${ms(d && d.values["p(99)"])}`;
    }),
    "thresholds:",
    ...Object.entries(m)
      .filter(([name, v]) => v.thresholds && !name.includes("{band:"))
      .map(([name, v]) => `  ${Object.values(v.thresholds).every((t) => t.ok) ? "PASS" : "FAIL"}  ${name} ${Object.keys(v.thresholds).join(", ")}`),
  ];
  return { stdout: `${lines.join("\n")}\n`, [SUMMARY_FILE]: JSON.stringify(data, null, 2) };
}
