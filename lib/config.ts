import * as yargs from "yargs";

export interface BenchmarkArgs {
  host: string;
  port: number;
  a: string;
  user: string;
  "data-size": number;
  clients: number;
  "json-out-file": string;
  "client-update-tick": number;
  "test-time": number;
  "rand-seed": number;
  "oss-cluster-api-distribute-subscribers": boolean;
  "measure-rtt-latency": boolean;
  "redis-timeout": number;
  "rate-limit": number;
  tls: boolean;
  "tls-key": string;
  "tls-cert": string;
  "tls-ca": string;
  "tls-key-passphrase": string;
  "reject-unauthorized": boolean;
  "keys-count": number;
  "hit-rate": number;
  "key-prefix": string;
  "tls-protocols": string;
  "tls-groups": string;
  "tls-ciphersuites": string;
  "tls-servername": string;
  "tls-session-reuse": boolean;
  "print-percentiles": string;
  "reconnect-interval": number;
  "read-only": boolean;
  "environment-file": string;
  "max-reconnect-attempts": number;
}

export function parseArgs(): BenchmarkArgs {
  const rawArgs = process.argv.slice(2);
  for (const [index, arg] of rawArgs.entries()) {
    if (
      /^--(tls-protocols|tls-groups|tls-ciphersuites|tls-servername|print-percentiles)=$/.test(
        arg,
      ) ||
      (/^--(tls-protocols|tls-groups|tls-ciphersuites|tls-servername|print-percentiles)$/.test(
        arg,
      ) &&
        rawArgs[index + 1] === "")
    )
      throw new Error("TLS settings and percentile lists cannot be empty");
  }
  return yargs
    .strictOptions()
    .parserConfiguration({ "duplicate-arguments-array": false })
    .option("host", { description: "Redis host", default: "127.0.0.1" })
    .option("port", { description: "Redis port", default: 6379 })
    .option("a", { description: "Password for Redis Auth", default: "" })
    .option("user", { description: "ACL-style AUTH username", default: "" })
    .option("data-size", { description: "Payload size in bytes", default: 300 })
    .option("clients", { description: "Number of connections", default: 1 })
    .option("json-out-file", { default: "" })
    .option("client-update-tick", { default: 1 })
    .option("test-time", { default: 0 })
    .option("rand-seed", { default: 12345 })
    .option("oss-cluster-api-distribute-subscribers", {
      type: "boolean",
      default: false,
    })
    .option("measure-rtt-latency", { type: "boolean", default: true })
    .option("redis-timeout", { default: 120000 })
    .option("rate-limit", {
      description: "Max operations per second (0 for unlimited)",
      default: 0,
    })
    .option("tls", {
      type: "boolean",
      description: "Enable TLS/SSL connection",
      default: false,
    })
    .option("tls-key", {
      description: "Path to client private key file",
      default: "",
    })
    .option("tls-cert", {
      description: "Path to client certificate file",
      default: "",
    })
    .option("tls-ca", {
      description: "Path to CA certificate file",
      default: "",
    })
    .option("tls-key-passphrase", {
      description: "Passphrase for encrypted private key file",
      default: "",
    })
    .option("reject-unauthorized", {
      type: "boolean",
      description: "Reject unauthorized TLS/SSL certificates",
      default: true,
    })
    .option("keys-count", {
      description: "Number of keys to be used",
      default: 16384,
    })
    .option("hit-rate", {
      description: "average hit rate for get and hget",
      default: 100,
    })
    .option("key-prefix", {
      description: "prefix for the keys used in the benchmark",
      default: "mixed-bench",
    })
    .option("tls-protocols", {
      type: "string",
      default: "",
      description: "Exact TLSv1.3; omission preserves runtime defaults",
    })
    .option("tls-groups", {
      type: "string",
      default: "",
      description: "Single TLS group; probed against the running Node/OpenSSL",
    })
    .option("tls-ciphersuites", {
      type: "string",
      default: "",
      description: "Single TLS 1.3 AEAD suite",
    })
    .option("tls-servername", {
      type: "string",
      default: "",
      description: "TLS SNI and certificate identity",
    })
    .option("tls-session-reuse", { type: "boolean", default: false })
    .option("print-percentiles", {
      type: "string",
      default: "50,99,99.9",
      description: "Handshake percentiles, suppressed when under-sampled",
    })
    .option("reconnect-interval", {
      type: "number",
      default: 0,
      description:
        "Reconnect each logical client after N successful commands (0 disables)",
    })
    .option("max-reconnect-attempts", {
      type: "number",
      default: 0,
      description:
        "Recovery retry limit (0 preserves unlimited retries); TLS control runs fail on initial connection errors",
    })
    .option("read-only", {
      type: "boolean",
      default: false,
      description: "Skip key preparation and send only GET/HGET",
    })
    .option("environment-file", {
      type: "string",
      default: "",
      description:
        "JSON with independently collected server/provider/build evidence (no secrets)",
    })
    .requiresArg([
      "tls-protocols",
      "tls-groups",
      "tls-ciphersuites",
      "tls-servername",
      "print-percentiles",
      "environment-file",
    ])
    .check((args) => {
      for (const name of ["reconnect-interval", "max-reconnect-attempts"]) {
        if (!Number.isSafeInteger(args[name]) || Number(args[name]) < 0)
          throw new Error(`${name} must be a nonnegative integer`);
      }
      for (const name of ["clients", "keys-count", "redis-timeout"]) {
        if (!Number.isSafeInteger(args[name]) || Number(args[name]) <= 0)
          throw new Error(`${name} must be a positive integer`);
      }
      if (!Number.isFinite(args["test-time"]) || args["test-time"] < 0)
        throw new Error("test-time must be finite and nonnegative");
      if (
        !Number.isFinite(args["client-update-tick"]) ||
        args["client-update-tick"] <= 0
      )
        throw new Error("client-update-tick must be finite and positive");
      return true;
    })
    .help().argv as BenchmarkArgs;
}
