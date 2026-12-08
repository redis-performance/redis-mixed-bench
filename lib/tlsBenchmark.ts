import tls = require("tls");
import { getFips } from "crypto";
import { readFileSync } from "fs";
import { BenchmarkArgs } from "./config";
import { HandshakeMetrics, parsePercentiles } from "./tlsMetrics";

const marker = Symbol("redis-mixed-bench TLS observer");
interface Tag {
  observer: TlsBenchmark;
  client: string;
}
type TaggedOptions = tls.ConnectionOptions & {
  [marker]?: Tag;
  reconnectStrategy?: unknown;
};

export function tlsSettings(argv: BenchmarkArgs): tls.ConnectionOptions {
  if (
    (argv["tls-protocols"] ||
      argv["tls-groups"] ||
      argv["tls-ciphersuites"] ||
      argv["tls-session-reuse"] ||
      argv["tls-servername"]) &&
    !argv.tls
  )
    throw new Error("TLS controls require --tls");
  if (argv["tls-protocols"] && !argv["reject-unauthorized"])
    throw new Error(
      "Controlled TLS benchmarks require certificate verification",
    );
  if (argv["tls-protocols"] && argv["tls-protocols"] !== "TLSv1.3")
    throw new Error(
      "tls-protocols supports only exact TLSv1.3; omit it for runtime defaults",
    );
  if (
    (argv["tls-groups"] || argv["tls-ciphersuites"]) &&
    argv["tls-protocols"] !== "TLSv1.3"
  )
    throw new Error("Group/suite control requires --tls-protocols TLSv1.3");
  if (
    argv["tls-groups"] &&
    (!/^[A-Za-z0-9_-]+$/.test(argv["tls-groups"]) ||
      argv["tls-groups"].toLowerCase() === "auto")
  )
    throw new Error("tls-groups requires one literal group (no fallback list)");
  if (
    argv["tls-ciphersuites"] &&
    ![
      "TLS_AES_128_GCM_SHA256",
      "TLS_AES_256_GCM_SHA384",
      "TLS_CHACHA20_POLY1305_SHA256",
    ].includes(argv["tls-ciphersuites"])
  )
    throw new Error(
      "tls-ciphersuites requires one supported TLS 1.3 AEAD suite",
    );
  const options: tls.ConnectionOptions = {
    ...(argv["tls-protocols"]
      ? { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" }
      : {}),
    ...(argv["tls-groups"] ? { ecdhCurve: argv["tls-groups"] } : {}),
    ...(argv["tls-ciphersuites"] ? { ciphers: argv["tls-ciphersuites"] } : {}),
    ...(argv["tls-servername"] ? { servername: argv["tls-servername"] } : {}),
  };
  if (argv.tls) {
    try {
      tls.createSecureContext(options);
    } catch {
      throw new Error(
        `TLS settings unsupported by Node ${process.versions.node} / OpenSSL ${process.versions.openssl}; requested group: ${argv["tls-groups"] || "runtime default"}`,
      );
    }
  }
  return options;
}

export class TlsBenchmark {
  readonly metrics: HandshakeMetrics;
  private restore?: () => void;
  private sockets = new Set<tls.TLSSocket>();
  private pending = new Map<tls.TLSSocket, () => void>();
  private attempts = new Set<string>();
  private established = new Set<string>();
  private sessions = new Map<string, Buffer>();
  private observations = new Map<
    string,
    { count: number; [key: string]: unknown }
  >();
  private serverMetadata = new Map<string, unknown>();
  private externalEvidence: unknown;
  private verificationFailures = new Set<string>();
  readonly requested;
  constructor(private argv: BenchmarkArgs) {
    this.metrics = new HandshakeMetrics(
      parsePercentiles(argv["print-percentiles"]),
    );
    this.requested = {
      protocol: argv["tls-protocols"] || "runtime default",
      group: argv["tls-groups"] || "runtime default",
      ciphersuite: argv["tls-ciphersuites"] || "runtime default",
      servername: argv["tls-servername"] || null,
      verify_certificate: argv["reject-unauthorized"],
      session_policy: argv["tls-session-reuse"]
        ? "reuse tickets per logical client and endpoint"
        : "no client session cache",
    };
    this.externalEvidence = argv["environment-file"]
      ? JSON.parse(readFileSync(argv["environment-file"], "utf8"))
      : null;
  }
  tag<T extends object>(options: T, client: string): T {
    return { ...options, [marker]: { observer: this, client } };
  }
  install(): void {
    const original = tls.connect;
    const observer = this;
    // node-redis 4 has no socket factory. Its standalone, discovery and lazy
    // cluster paths all call tls.connect(options); the symbol survives spreads.
    const wrapped = function (options: TaggedOptions, ...rest: unknown[]) {
      if (options?.[marker]?.observer !== observer)
        return Reflect.apply(original, tls, [options, ...rest]);
      const tag = options[marker]!;
      const endpoint = `${options.host}:${options.port}`;
      const role = options.reconnectStrategy === false ? "discovery" : "data";
      const identity = `${tag.client}/${role}/${endpoint}`;
      const session = observer.argv["tls-session-reuse"]
        ? observer.sessions.get(identity)
        : undefined;
      const socket = Reflect.apply(original, tls, [
        { ...options, ...(session ? { session } : {}) },
        ...rest,
      ]) as tls.TLSSocket;
      observer.observe(socket, endpoint, identity, tag.client, role);
      return socket;
    } as typeof tls.connect;
    tls.connect = wrapped;
    this.restore = () => {
      if (tls.connect === wrapped) tls.connect = original;
    };
  }
  private groupEvidence(actual: {
    endpoint: string;
    certificate_sha256: string;
    protocol: string | null;
    ciphersuite: string;
  }): unknown {
    const evidence = this.externalEvidence;
    if (
      !evidence ||
      typeof evidence !== "object" ||
      !("tls_group_evidence" in evidence) ||
      !Array.isArray(evidence.tls_group_evidence)
    )
      return null;
    return (
      evidence.tls_group_evidence.find((item: unknown) => {
        if (!item || typeof item !== "object") return false;
        const entry = item as Record<string, unknown>;
        return (
          entry.endpoint === actual.endpoint &&
          entry.certificate_sha256 === actual.certificate_sha256 &&
          entry.protocol === actual.protocol &&
          entry.ciphersuite === actual.ciphersuite &&
          entry.group === this.argv["tls-groups"] &&
          typeof entry.source === "string" &&
          entry.source.length > 0 &&
          typeof entry.observed_at === "string" &&
          Number.isFinite(Date.parse(entry.observed_at)) &&
          typeof entry.evidence === "string" &&
          entry.evidence.length > 0
        );
      }) ?? null
    );
  }
  private observe(
    socket: tls.TLSSocket,
    endpoint: string,
    identity: string,
    client: string,
    role: "discovery" | "data",
  ) {
    this.sockets.add(socket);
    let start: number | undefined;
    let done = false;
    let connected = false;
    let repeat = false;
    const finish = (
      outcome: "full" | "resumed" | "failed" | "unfinished",
      us?: number,
    ) => {
      if (done) return;
      done = true;
      this.pending.delete(socket);
      if (start !== undefined) {
        this.metrics.record(outcome, repeat, us);
        if (
          outcome === "failed" &&
          (this.argv["tls-protocols"] ||
            this.argv["tls-groups"] ||
            this.argv["tls-ciphersuites"])
        )
          this.verificationFailures.add(
            "A TLS handshake failed in the controlled run",
          );
      } else if (outcome === "failed") this.metrics.tcpFailures++;
    };
    this.pending.set(socket, () => finish("unfinished"));
    socket.prependOnceListener("connect", () => {
      start = performance.now();
      repeat = this.attempts.has(identity);
      this.attempts.add(identity);
      this.metrics.attempts++;
    });
    socket.once("secureConnect", () => {
      const end = performance.now();
      connected = true;
      this.established.add(`${client}/${endpoint}`);
      const resumed = socket.isSessionReused();
      const key = socket.getEphemeralKeyInfo() as { name?: string } | null;
      const certificate = socket.getPeerX509Certificate();
      const actual = {
        endpoint,
        connection_role: role,
        phase: client === "preparation" ? "preparation" : "workload",
        protocol: socket.getProtocol(),
        ciphersuite: socket.getCipher().standardName || socket.getCipher().name,
        group: key?.name || "unavailable",
        group_source: key?.name
          ? "TLSSocket.getEphemeralKeyInfo"
          : "Node API did not expose a group",
        certificate_sha256: certificate?.fingerprint256 || "unavailable",
        certificate_key_algorithm:
          certificate?.publicKey.asymmetricKeyType || "unavailable",
        authorized: socket.authorized,
        resumed,
        group_evidence: null as unknown,
      };
      if (actual.group === "unavailable" && !resumed)
        actual.group_evidence = this.groupEvidence(actual);
      if (
        this.argv["tls-protocols"] &&
        actual.protocol !== this.argv["tls-protocols"]
      )
        this.verificationFailures.add(
          "Negotiated protocol differs from requested protocol",
        );
      if (
        this.argv["tls-ciphersuites"] &&
        actual.ciphersuite !== this.argv["tls-ciphersuites"]
      )
        this.verificationFailures.add(
          "Negotiated cipher differs from requested suite",
        );
      if (
        this.argv["tls-groups"] &&
        !resumed &&
        actual.group !== this.argv["tls-groups"] &&
        !(actual.group === "unavailable" && actual.group_evidence)
      )
        this.verificationFailures.add(
          "Negotiated group differs from request or is unavailable without matching independent evidence; supply endpoint/certificate-bound tls_group_evidence or upgrade Node",
        );
      const signature = JSON.stringify(actual);
      const prior = this.observations.get(signature);
      if (prior) prior.count++;
      else this.observations.set(signature, { ...actual, count: 1 });
      finish(
        resumed ? "resumed" : "full",
        start === undefined ? undefined : (end - start) * 1000,
      );
    });
    if (this.argv["tls-session-reuse"])
      socket.on("session", (session) => this.sessions.set(identity, session));
    socket.on("error", () => {
      if (connected) this.metrics.transportErrors++;
      else finish("failed");
    });
    socket.once("close", () => {
      if (!done) finish("failed");
      this.sockets.delete(socket);
    });
  }
  hasEstablished(client: string, host?: string, port?: number): boolean {
    return this.established.has(`${client}/${host}:${port}`);
  }
  assertValid() {
    if (this.verificationFailures.size)
      throw new Error([...this.verificationFailures].join("; "));
  }
  addServerMetadata(endpoint: string, metadata: unknown) {
    this.serverMetadata.set(endpoint, metadata);
  }
  cancelPending() {
    for (const [socket, finish] of this.pending) {
      finish();
      socket.destroy(
        Object.assign(new Error("Benchmark stopped during connection setup"), {
          code: "BENCHMARK_STOPPED",
        }),
      );
    }
  }
  finish() {
    this.cancelPending();
    for (const socket of this.sockets) socket.destroy();
    this.restore?.();
    this.sessions.clear();
  }
  summary() {
    return {
      requested: this.requested,
      verification_failures: [...this.verificationFailures],
      runtime: {
        node: process.versions.node,
        openssl: process.versions.openssl,
        node_redis: require("redis/package.json").version,
        redis_client: require("@redis/client/package.json").version,
        architecture: process.arch,
        platform: process.platform,
        fips: getFips(),
        provider: "unavailable: Node does not expose loaded OpenSSL providers",
        toolchain: "unavailable: not exposed by Node runtime",
      },
      actual_connections: [...this.observations.values()],
      servers: Object.fromEntries(this.serverMetadata),
      external_evidence: {
        verification: "operator supplied; not inferred from client negotiation",
        data: this.externalEvidence,
      },
      handshakes: this.metrics.summary(),
    };
  }
}
