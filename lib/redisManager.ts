import {
  createClient,
  createCluster,
  RedisClientOptions,
  RedisClusterOptions,
  ErrorReply,
} from "redis";
import { RedisSocketOptions } from "@redis/client/dist/lib/client/socket";
import { commanderRoutine, CommandStats } from "./commander";
import {
  updateCLI,
  writeFinalResults,
  createRttHistogram,
  RttAccumulator,
} from "./metrics";
import { RateLimiter } from "./rateLimiter";
import { BenchmarkArgs } from "./config";
import { TlsBenchmark, tlsSettings } from "./tlsBenchmark";
import { parsePercentiles } from "./tlsMetrics";
import * as fs from "fs";

type Client =
  | ReturnType<typeof createCluster>
  | ReturnType<typeof createClient>;

async function collectServerMetadata(client: Client, observer: TlsBenchmark) {
  const nodes =
    "masters" in client
      ? await Promise.all(
          client.masters
            .filter((node) => node.client)
            .map((node) => client.nodeClient(node)),
        )
      : [client];
  for (const node of nodes) {
    if (!node.isReady) continue;
    const socket = node.options?.socket as
      | { host?: string; port?: number }
      | undefined;
    const endpoint = `${socket?.host}:${socket?.port}`;
    const metadata: Record<string, unknown> = {
      source: "read-only INFO server / CONFIG GET on existing connection",
      collected_at: new Date().toISOString(),
    };
    try {
      const info = await node.info("server");
      const fields = Object.fromEntries(
        info
          .split("\r\n")
          .filter((line) => line.includes(":"))
          .map((line) => {
            const i = line.indexOf(":");
            return [line.slice(0, i), line.slice(i + 1)];
          }),
      );
      metadata.server = Object.fromEntries(
        [
          "redis_version",
          "redis_build_id",
          "redis_mode",
          "os",
          "arch_bits",
          "gcc_version",
          "openssl_version",
        ].map((key) => [key, fields[key] || "unavailable"]),
      );
    } catch {
      metadata.server = "unavailable: INFO denied or failed";
    }
    try {
      metadata.tls_config = Object.assign(
        {},
        ...(await Promise.all(
          [
            "tls-groups",
            "tls-protocols",
            "tls-ciphersuites",
            "tls-session-caching",
            "tls-session-cache-timeout",
          ].map((key) => node.configGet(key)),
        )),
      );
    } catch {
      metadata.tls_config = "unavailable: CONFIG GET denied or failed";
    }
    metadata.crypto_provider =
      "unavailable: Redis does not expose loaded providers";
    observer.addServerMetadata(endpoint, metadata);
  }
}

export async function runBenchmark(argv: BenchmarkArgs): Promise<void> {
  const controlled = !!(
    argv["tls-protocols"] ||
    argv["tls-groups"] ||
    argv["tls-ciphersuites"]
  );
  const tlsOptions = tlsSettings(argv);
  parsePercentiles(argv["print-percentiles"]);
  const observer = argv.tls ? new TlsBenchmark(argv) : undefined;
  console.log("redis-mixed-bench (node-redis version)");
  console.log(`Using random seed: ${argv["rand-seed"]}`);
  if (argv.tls)
    console.log(
      `TLS enabled: Node ${process.versions.node}, OpenSSL ${process.versions.openssl}`,
    );

  const totalMessagesRef = { value: 0 };
  const totalConnectsRef = { value: 0 };
  const isRunningRef = { value: true };
  const messageRateTs: number[] = [];
  const rttAccumulator = argv["measure-rtt-latency"]
    ? new RttAccumulator()
    : null;
  const rttHistogram = argv["measure-rtt-latency"]
    ? createRttHistogram()
    : null;
  if (rttAccumulator && rttHistogram) rttAccumulator.setHistogram(rttHistogram);
  const socketOptions: RedisSocketOptions = {
    host: argv.host,
    port: argv.port,
    connectTimeout: argv["redis-timeout"],
    tls: argv.tls,
    rejectUnauthorized: argv["reject-unauthorized"],
    key: argv["tls-key"]
      ? await fs.promises.readFile(argv["tls-key"])
      : undefined,
    passphrase: argv["tls-key-passphrase"] || undefined,
    cert: argv["tls-cert"]
      ? await fs.promises.readFile(argv["tls-cert"])
      : undefined,
    ca: argv["tls-ca"] ? await fs.promises.readFile(argv["tls-ca"]) : undefined,
    ...tlsOptions,
  };
  const clients: Client[] = [];
  const create = (id: string) => {
    const options = { ...socketOptions };
    // node-redis 4 invokes the strategy on each node's merged socket options.
    options.reconnectStrategy = function (
      this: { host?: string; port?: number },
      retries,
      cause,
    ) {
      if (
        !isRunningRef.value ||
        (controlled &&
          (cause instanceof ErrorReply ||
            !observer?.hasEstablished(id, this.host, this.port) ||
            /SSL|TLS|CERT|UNABLE_TO_VERIFY/.test(
              (cause as NodeJS.ErrnoException).code || "",
            ))) ||
        (argv["max-reconnect-attempts"] > 0 &&
          retries >= argv["max-reconnect-attempts"])
      )
        return false;
      return Math.min(retries * 50, 500);
    };
    const clientOptions: RedisClientOptions = {
      socket: observer ? observer.tag(options, id) : options,
      username: argv.user || undefined,
      password: argv.a || undefined,
      disableClientInfo: true,
    };
    const clusterOptions: RedisClusterOptions = {
      rootNodes: [clientOptions],
      defaults: clientOptions,
      useReplicas: false,
      minimizeConnections: true,
    };
    const client = argv["oss-cluster-api-distribute-subscribers"]
      ? createCluster(clusterOptions)
      : createClient(clientOptions);
    client.on("error", (error) => {
      if (observer && error instanceof ErrorReply)
        observer.metrics.redisErrors++;
      if (
        observer &&
        error instanceof Error &&
        error.constructor.name === "SocketClosedUnexpectedlyError"
      )
        observer.metrics.transportErrors++;
      console.error(
        "Redis connection error:",
        error instanceof Error ? error.message : "unknown error",
      );
    });
    clients.push(client);
    return client;
  };
  const getKeys = Array.from(
    { length: argv["keys-count"] },
    (_, i) => `${argv["key-prefix"]}:string:${i}`,
  );
  const hgetKeys = Array.from(
    { length: argv["keys-count"] },
    (_, i) => `${argv["key-prefix"]}:hash:${i}`,
  );
  const hashField = `${argv["key-prefix"]}:field`;
  if (argv["hit-rate"] < 0 || argv["hit-rate"] > 100) {
    console.warn("hit-rate must be between 0 and 100; using 100");
    argv["hit-rate"] = 100;
  }
  const count = Math.floor((argv["keys-count"] * argv["hit-rate"]) / 100);
  const setKeys = getKeys.slice(0, count);
  const hsetKeys = hgetKeys.slice(0, count);
  let failed: unknown;
  let resultsWritten = false;
  const runStart = Date.now();
  const routines: Promise<CommandStats>[] = [];
  const extra = () => ({
    Status: failed ? "failed" : "completed",
    ...(observer ? { TLS: observer.summary() } : {}),
    Workload: {
      seed: argv["rand-seed"],
      random_stream: "independent seed:client-index streams",
      clients: argv.clients,
      data_size: argv["data-size"],
      keys_count: argv["keys-count"],
      key_prefix: argv["key-prefix"],
      hit_rate: argv["hit-rate"],
      read_only: argv["read-only"],
      reconnect_interval: argv["reconnect-interval"],
      max_reconnect_attempts: argv["max-reconnect-attempts"],
      test_time: argv["test-time"],
      rate_limit: argv["rate-limit"],
      redis_timeout: argv["redis-timeout"],
      command_mix: argv["read-only"]
        ? "GET/HGET equal probability"
        : "SET/GET/HSET/HGET equal probability",
    },
  });
  observer?.install();
  try {
    if (!argv["read-only"]) {
      const prep = create("preparation");
      console.log("preparing the server keys");
      await prep.connect();
      observer?.assertValid();
      await Promise.all(
        getKeys.flatMap((key, i) => [
          prep.del(key),
          prep.hDel(hgetKeys[i], hashField),
        ]),
      );
      await Promise.all(
        getKeys
          .slice(0, count)
          .flatMap((key, i) => [
            prep.set(key, "someValue"),
            prep.hSet(hgetKeys[i], hashField, "someValue"),
          ]),
      );
      if (observer) await collectServerMetadata(prep, observer);
      await prep.disconnect();
      console.log("preparation finished");
    }
    for (let i = 0; i < argv.clients; i++) {
      const client = create(`worker-${i}`);
      const limiter =
        argv["rate-limit"] > 0
          ? new RateLimiter(argv["rate-limit"] / argv.clients)
          : null;
      const routine = commanderRoutine(
        argv["data-size"],
        client,
        isRunningRef,
        totalMessagesRef,
        getKeys,
        setKeys,
        hgetKeys,
        hsetKeys,
        hashField,
        rttAccumulator,
        limiter,
        {
          readOnly: argv["read-only"],
          reconnectInterval: argv["reconnect-interval"],
          seed: `${argv["rand-seed"]}:${i}`,
          onRedisError: (error) => {
            if (observer && error instanceof ErrorReply)
              observer.metrics.redisErrors++;
            observer?.assertValid();
          },
          onConnect: () => {
            observer?.assertValid();
            totalConnectsRef.value++;
          },
        },
      );
      routine.catch((error) => {
        if (error?.code !== "BENCHMARK_STOPPED") failed = error;
        isRunningRef.value = false;
      });
      routines.push(routine);
    }
    const { startTime, now, perSecondStats } = await updateCLI(
      argv["client-update-tick"],
      0,
      argv["test-time"],
      isRunningRef,
      totalMessagesRef,
      totalConnectsRef,
      messageRateTs,
      rttAccumulator,
      rttHistogram,
    );
    observer?.cancelPending();
    const settled = await Promise.allSettled(routines);
    const stats = settled.flatMap((item) =>
      item.status === "fulfilled" ? [item.value] : [],
    );
    if (failed) throw failed;
    observer?.assertValid();
    const totals = stats.reduce(
      (sum, item) => ({
        set: sum.set + item.set,
        get: sum.get + item.get,
        hSet: sum.hSet + item.hSet,
        hGet: sum.hGet + item.hGet,
      }),
      { set: 0, get: 0, hSet: 0, hGet: 0 },
    );
    console.log("Total Command Statistics:", totals);
    if (observer)
      for (const client of clients)
        if (client.isOpen) await collectServerMetadata(client, observer);
    observer?.finish();
    writeFinalResults(
      startTime,
      now,
      argv,
      totalMessagesRef.value,
      0,
      messageRateTs,
      rttHistogram,
      perSecondStats,
      extra(),
    );
    resultsWritten = true;
  } catch (error) {
    failed = error;
  } finally {
    isRunningRef.value = false;
    observer?.finish();
    await Promise.allSettled(
      clients
        .filter((client) => client.isOpen)
        .map((client) => client.disconnect()),
    );
    await Promise.allSettled(routines);
    if (!resultsWritten)
      writeFinalResults(
        runStart,
        Date.now(),
        argv,
        totalMessagesRef.value,
        0,
        messageRateTs,
        rttHistogram,
        [],
        extra(),
      );
    if (observer)
      console.log("TLS summary:", JSON.stringify(observer.summary()));
  }
  if (failed) throw failed;
}
