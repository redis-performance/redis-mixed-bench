const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  HandshakeLatency,
  HandshakeMetrics,
  parsePercentiles,
} = require("../../dist/lib/tlsMetrics");

test("sample-aware tails, raw maximum, empty rows and configurable percentiles", () => {
  const h = new HandshakeLatency();
  assert.deepEqual(h.summary([50, 100]), {
    samples: 0,
    max_us: null,
    percentiles_us: { 50: null, 100: null },
  });
  for (let i = 1; i <= 100; i++) h.add(i + 0.125);
  let s = h.summary([0, 50, 99, 99.9, 100]);
  assert.equal(s.samples, 100);
  assert.equal(s.max_us, 100.125);
  assert.equal(s.percentiles_us[99], 99);
  assert.equal(s.percentiles_us[99.9], null);
  for (let i = 0; i < 900; i++) h.add(1);
  assert.notEqual(h.summary([99.9]).percentiles_us[99.9], null);
  for (const invalid of ["", "NaN", "Infinity", "-1", "101", "1,,2"])
    assert.throws(() => parsePercentiles(invalid));
  assert.deepEqual(parsePercentiles("50,99,99.99,100"), [50, 99, 99.99, 100]);
});

test("sparse seconds, reconnect-only samples, failures and bounded retention", () => {
  const metrics = new HandshakeMetrics([50, 99, 100], 60);
  const now = performance.now();
  metrics.record("full", false, 12, now);
  metrics.record("resumed", true, 4, now + 2000);
  metrics.record("failed", true, undefined, now + 2000);
  let s = metrics.summary();
  assert.deepEqual(
    s.intervals.seconds.map((row) => row.second),
    [0, 2],
  );
  assert.equal(s.latency.samples, 2);
  assert.equal(s.reconnect_latency.samples, 1);
  assert.equal(s.intervals.seconds[1].repeats, 2);
  assert.equal(s.intervals.seconds[1].latency.percentiles_us[99], null);
  metrics.record("full", true, 20, now + 62000);
  s = metrics.summary();
  assert.equal(s.intervals.earlier_outcomes, 3);
  assert.deepEqual(
    s.intervals.seconds.map((row) => row.second),
    [62],
  );
  assert.equal(s.latency.samples, 3);
});
