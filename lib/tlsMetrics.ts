import * as hdr from "hdr-histogram-js";

export function parsePercentiles(value: string): number[] {
  const parts = value.split(",");
  if (
    parts.some(
      (part) =>
        !part.trim() ||
        !Number.isFinite(Number(part)) ||
        Number(part) < 0 ||
        Number(part) > 100,
    )
  ) {
    throw new Error(
      "print-percentiles must be comma-separated finite numbers between 0 and 100",
    );
  }
  return [...new Set(parts.map(Number))];
}

export class HandshakeLatency {
  private histogram = hdr.build({
    lowestDiscernibleValue: 1,
    highestTrackableValue: 3_600_000_000,
    numberOfSignificantValueDigits: 3,
    autoResize: true,
  });
  private maximum: number | null = null;
  add(us: number): void {
    this.histogram.recordValue(Math.max(1, Math.round(us)));
    this.maximum = Math.max(this.maximum ?? 0, us);
  }
  summary(percentiles: number[]) {
    const n = this.histogram.totalCount;
    return {
      samples: n,
      max_us: this.maximum,
      percentiles_us: Object.fromEntries(
        percentiles.map((p) => [
          String(p),
          n > 0 && (p === 100 || (n * (100 - p)) / 100 >= 1 - 1e-10)
            ? this.histogram.getValueAtPercentile(p)
            : null,
        ]),
      ),
    };
  }
}

type Outcome = "full" | "resumed" | "failed" | "unfinished";
class HandshakeRow {
  full = 0;
  resumed = 0;
  failed = 0;
  unfinished = 0;
  repeats = 0;
  latency = new HandshakeLatency();
  reconnectLatency = new HandshakeLatency();
  record(outcome: Outcome, repeat: boolean, us?: number) {
    this[outcome]++;
    if (repeat) this.repeats++;
    if (us !== undefined) {
      this.latency.add(us);
      if (repeat) this.reconnectLatency.add(us);
    }
  }
  summary(percentiles: number[]) {
    return {
      full: this.full,
      resumed: this.resumed,
      failed: this.failed,
      unfinished: this.unfinished,
      repeats: this.repeats,
      latency: this.latency.summary(percentiles),
      reconnect_latency: this.reconnectLatency.summary(percentiles),
    };
  }
}

export class HandshakeMetrics {
  readonly startedAt = new Date().toISOString();
  private start = performance.now();
  private total = new HandshakeRow();
  private seconds = new Map<number, HandshakeRow>();
  private dropped = 0;
  attempts = 0;
  tcpFailures = 0;
  transportErrors = 0;
  redisErrors = 0;
  constructor(
    private percentiles: number[],
    private window = 60,
  ) {}
  record(
    outcome: Outcome,
    repeat: boolean,
    us?: number,
    now = performance.now(),
  ) {
    this.total.record(outcome, repeat, us);
    const second = Math.floor((now - this.start) / 1000);
    for (const [key, row] of this.seconds) {
      if (key <= second - this.window) {
        this.dropped += row.full + row.resumed + row.failed + row.unfinished;
        this.seconds.delete(key);
      }
    }
    let row = this.seconds.get(second);
    if (!row) this.seconds.set(second, (row = new HandshakeRow()));
    row.record(outcome, repeat, us);
  }
  summary() {
    return {
      started_at: this.startedAt,
      timing:
        "TCP connect event to secureConnect (includes certificate verification; excludes DNS/TCP and Redis setup)",
      attempts: this.attempts,
      tcp_failures: this.tcpFailures,
      transport_errors: this.transportErrors,
      redis_errors: this.redisErrors,
      ...this.total.summary(this.percentiles),
      intervals: {
        window_seconds: this.window,
        earlier_outcomes: this.dropped,
        seconds: [...this.seconds].map(([second, row]) => ({
          second,
          ...row.summary(this.percentiles),
        })),
      },
    };
  }
}
