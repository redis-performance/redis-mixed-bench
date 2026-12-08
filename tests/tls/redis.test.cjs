const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { once } = require("node:events");
const { spawn, execFileSync } = require("node:child_process");
const { createClient } = require("redis");
const { certificates } = require("./fixtures.cjs");
const fixture = certificates();
const { X509Certificate } = require("node:crypto");
const evidence = new Map();
const binary = process.env.REDIS_SERVER;
if (!binary)
  throw new Error(
    "Set REDIS_SERVER to a Redis binary with TLS and tls-groups support",
  );
const children = [];
after(async () => {
  await Promise.all(
    children
      .filter((child) => child.exitCode === null)
      .map((child) => {
        child.kill("SIGTERM");
        return once(child, "exit");
      }),
  );
  fixture.cleanup();
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  return port;
}
async function start(group, extra = [], cluster = false) {
  const port = await freePort();
  const dir = path.join(fixture.dir, String(port));
  fs.mkdirSync(dir);
  const opts = [
    "--bind",
    "127.0.0.1",
    "--protected-mode",
    "no",
    "--save",
    "",
    "--appendonly",
    "no",
    "--dir",
    dir,
  ];
  if (group)
    opts.push(
      "--port",
      "0",
      "--tls-port",
      String(port),
      "--tls-cert-file",
      path.join(fixture.dir, "server.crt"),
      "--tls-key-file",
      path.join(fixture.dir, "server.key"),
      "--tls-ca-cert-file",
      path.join(fixture.dir, "ca.crt"),
      "--tls-auth-clients",
      "no",
      "--tls-protocols",
      "TLSv1.3",
      "--tls-groups",
      group,
      "--tls-ciphersuites",
      "TLS_AES_128_GCM_SHA256",
    );
  else opts.push("--port", String(port));
  const busPort = cluster ? await freePort() : undefined;
  if (cluster)
    opts.push(
      "--cluster-enabled",
      "yes",
      "--cluster-config-file",
      "nodes.conf",
      "--cluster-port",
      String(busPort),
      "--cluster-announce-ip",
      "127.0.0.1",
      "--tls-cluster",
      "yes",
      "--cluster-node-timeout",
      "1000",
    );
  const child = spawn(binary, [...opts, ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let logs = "";
  child.stdout.on("data", (b) => logs.length < 100000 && (logs += b));
  child.stderr.on("data", (b) => logs.length < 100000 && (logs += b));
  const socket = {
    host: "127.0.0.1",
    port,
    reconnectStrategy: false,
    ...(group
      ? {
          tls: true,
          ca: fixture.ca,
          cert: fixture.cert,
          key: fixture.key,
          ecdhCurve: group,
          minVersion: extra.includes("TLSv1.2") ? "TLSv1.2" : "TLSv1.3",
          maxVersion: extra.includes("TLSv1.2") ? "TLSv1.2" : "TLSv1.3",
        }
      : {}),
  };
  let lastError;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Redis exited: ${logs}`);
    const client = createClient({ socket, disableClientInfo: true });
    client.on("error", () => {});
    try {
      await client.connect();
      if (group && !extra.includes("TLSv1.2")) {
        const restriction = await client.configGet("tls-groups");
        assert.equal(restriction["tls-groups"], group);
        evidence.set(port, {
          endpoint: `127.0.0.1:${port}`,
          certificate_sha256: new X509Certificate(fixture.cert).fingerprint256,
          protocol: "TLSv1.3",
          ciphersuite: "TLS_AES_128_GCM_SHA256",
          group,
          source:
            "read-only CONFIG GET on disposable direct Redis endpoint, cross-checked by incompatible-group tests",
          observed_at: new Date().toISOString(),
          evidence: JSON.stringify(restriction),
        });
      }
      return { port, busPort, child, client, socket };
    } catch (error) {
      lastError = error;
      if (client.isOpen) await client.disconnect();
      await delay(50);
    }
  }
  throw new Error(`Redis did not start: ${lastError} ${logs}`);
}
let outputId = 0;
async function bench(server, options = [], expectSuccess = true) {
  const output = path.join(fixture.dir, `result-${outputId++}.json`);
  const evidenceFile = path.join(fixture.dir, `evidence-${outputId}.json`);
  fs.writeFileSync(
    evidenceFile,
    JSON.stringify({ tls_group_evidence: [...evidence.values()] }),
  );
  const args = [
    "dist/bin/bench-mixed.js",
    `--environment-file=${evidenceFile}`,
    "--host=127.0.0.1",
    `--port=${server.port}`,
    "--clients=2",
    "--keys-count=40",
    "--test-time=0.25",
    "--client-update-tick=0.1",
    "--redis-timeout=1000",
    `--json-out-file=${output}`,
    ...options,
  ];
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (b) => logs.length < 100000 && (logs += b));
  child.stderr.on("data", (b) => logs.length < 100000 && (logs += b));
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  const [code, signal] = await once(child, "exit");
  clearTimeout(timer);
  assert.equal(signal, null, logs);
  if (expectSuccess) assert.equal(code, 0, logs);
  else assert.notEqual(code, 0, logs);
  return {
    result: fs.existsSync(output) ? JSON.parse(fs.readFileSync(output)) : null,
    logs,
  };
}
const tlsArgs = (group) => [
  "--tls",
  `--tls-ca=${path.join(fixture.dir, "ca.crt")}`,
  "--tls-protocols=TLSv1.3",
  `--tls-groups=${group}`,
  "--tls-ciphersuites=TLS_AES_128_GCM_SHA256",
];
function checkTls(result, group) {
  assert.equal(result.Status, "completed");
  assert.equal(
    result.TLS.runtime.node_redis,
    require("redis/package.json").version,
  );
  assert.equal(
    result.TLS.runtime.redis_client,
    require("@redis/client/package.json").version,
  );
  assert.ok(result.TotalMessages > 0);
  assert.ok(result.TLS.actual_connections.length > 0);
  for (const actual of result.TLS.actual_connections) {
    assert.equal(actual.protocol, "TLSv1.3");
    assert.equal(actual.ciphersuite, "TLS_AES_128_GCM_SHA256");
    if (!actual.resumed) {
      if (actual.group === "unavailable")
        assert.equal(actual.group_evidence.group, group);
      else assert.equal(actual.group, group);
    }
    assert.equal(actual.authorized, true);
  }
  assert.equal(result.TLS.handshakes.failed, 0);
  assert.equal(
    result.TLS.handshakes.attempts,
    result.TLS.handshakes.full +
      result.TLS.handshakes.resumed +
      result.TLS.handshakes.unfinished,
  );
  assert.equal(
    result.TLS.handshakes.latency.samples,
    result.TLS.handshakes.full + result.TLS.handshakes.resumed,
  );
}

test("plaintext defaults and required two-client five-second smoke", async () => {
  const server = await start();
  try {
    const { result, logs } = await bench(server, [
      "--test-time=5",
      "--keys-count=16384",
    ]);
    assert.ok(result.TotalMessages > 0);
    assert.equal(result.TLS, undefined);
    assert.match(logs, /Starting benchmark/);
  } finally {
    await server.client.disconnect();
  }
});
for (const group of ["X25519", "X25519MLKEM768"]) {
  test(`${group}: verified server restriction, persistent and planned reconnect workloads`, async () => {
    const server = await start(group);
    try {
      assert.equal(
        (await server.client.configGet("tls-groups"))["tls-groups"],
        group,
      );
      assert.equal(
        (await server.client.configGet("tls-protocols"))["tls-protocols"],
        "TLSv1.3",
      );
      const persistent = (await bench(server, tlsArgs(group))).result;
      checkTls(persistent, group);
      assert.equal(persistent.TLS.handshakes.full, 3); // preparation plus two workers
      assert.equal(persistent.TLS.handshakes.repeats, 0);
      assert.equal(persistent.TLS.handshakes.latency.percentiles_us[99], null);
      const reconnect = (
        await bench(server, [
          ...tlsArgs(group),
          "--reconnect-interval=10",
          "--read-only",
          "--print-percentiles=50,99,99.9,100",
        ])
      ).result;
      checkTls(reconnect, group);
      assert.ok(reconnect.TLS.handshakes.full > 2);
      assert.ok(reconnect.TLS.handshakes.reconnect_latency.samples > 0);
      assert.equal(
        reconnect.TLS.actual_connections[0].certificate_sha256,
        persistent.TLS.actual_connections[0].certificate_sha256,
      );
      const dbsize = await server.client.dbSize();
      await bench(server, [
        ...tlsArgs(group),
        "--read-only",
        "--key-prefix=should-not-exist",
      ]);
      assert.equal(await server.client.dbSize(), dbsize);
      assert.deepEqual(await server.client.keys("should-not-exist*"), []);
      const resumed = (
        await bench(server, [
          ...tlsArgs(group),
          "--read-only",
          "--reconnect-interval=10",
          "--tls-session-reuse",
        ])
      ).result;
      checkTls(resumed, group);
      assert.ok(resumed.TLS.handshakes.resumed > 0);
    } finally {
      await server.client.disconnect();
    }
  });
}

test("ordinary TLS defaults and explicit insecure mode still work", async () => {
  const server = await start("X25519");
  try {
    const trusted = (
      await bench(server, [
        "--tls",
        `--tls-ca=${path.join(fixture.dir, "ca.crt")}`,
        "--read-only",
      ])
    ).result;
    assert.equal(trusted.TLS.requested.protocol, "runtime default");
    assert.equal(trusted.TLS.handshakes.full, 2);
    const insecure = (
      await bench(server, [
        "--tls",
        "--reject-unauthorized=false",
        "--read-only",
      ])
    ).result;
    assert.equal(insecure.TLS.requested.verify_certificate, false);
    assert.equal(insecure.TLS.actual_connections[0].authorized, false);
  } finally {
    await server.client.disconnect();
  }
});

test("mismatched groups, TLS version, trust and invalid options fail explicitly", async () => {
  const server = await start("X25519");
  try {
    const mismatch = (
      await bench(server, [...tlsArgs("X25519MLKEM768"), "--read-only"], false)
    ).result;
    assert.equal(mismatch.Status, "failed");
    assert.equal(mismatch.TLS.handshakes.full, 0);
    assert.equal(mismatch.TLS.handshakes.failed, 2);
    const ca = (
      await bench(
        server,
        ["--tls", "--tls-protocols=TLSv1.3", "--read-only"],
        false,
      )
    ).result;
    assert.equal(ca.TLS.handshakes.failed, 2);
    for (const invalid of [
      "--tls-groups=garbage",
      "--tls-groups=auto",
      "--tls-groups",
      "--tls-groups=",
      "--tls-groups=X25519:X25519MLKEM768",
      "--tls-protocols=TLSv1.2",
      "--tls-ciphersuites=BAD",
      "--tls-servername=wrong.example.invalid",
      "--print-percentiles=NaN",
      "--print-percentiles=101",
      "--reconnect-interval=-1",
    ])
      await bench(server, [...tlsArgs("X25519"), invalid], false);
    const secret = "never-log-this-passphrase";
    const failed = await bench(
      server,
      [...tlsArgs("X25519MLKEM768"), `--tls-key-passphrase=${secret}`],
      false,
    );
    assert.ok(!failed.logs.includes(secret));
    assert.ok(!JSON.stringify(failed.result).includes(secret));
  } finally {
    await server.client.disconnect();
  }
  const old = await start("X25519", ["--tls-protocols", "TLSv1.2"]);
  try {
    const r = (await bench(old, [...tlsArgs("X25519"), "--read-only"], false))
      .result;
    assert.equal(r.TLS.handshakes.failed, 2);
  } finally {
    await old.client.disconnect();
  }
});

for (const group of ["X25519", "X25519MLKEM768"]) {
  test(`${group}: cluster discovery, all lazy primaries and reconnects`, async () => {
    const servers = [];
    try {
      for (let i = 0; i < 3; i++) servers.push(await start(group, [], true));
      for (const node of servers.slice(1))
        await servers[0].client.sendCommand([
          "CLUSTER",
          "MEET",
          "127.0.0.1",
          String(node.port),
          String(node.busPort),
        ]);
      for (let i = 0; i < 3; i++)
        await servers[i].client.sendCommand([
          "CLUSTER",
          "ADDSLOTSRANGE",
          String(Math.floor((i * 16384) / 3)),
          String(Math.floor(((i + 1) * 16384) / 3) - 1),
        ]);
      for (let i = 0; i < 100; i++) {
        if (
          (await servers[0].client.sendCommand(["CLUSTER", "INFO"])).includes(
            "cluster_state:ok",
          )
        )
          break;
        await delay(100);
      }
      const options = [
        ...tlsArgs(group),
        "--oss-cluster-api-distribute-subscribers",
        "--read-only",
      ];
      const persistent = (await bench(servers[0], options)).result;
      checkTls(persistent, group);
      const endpoints = new Set(
        persistent.TLS.actual_connections.map((c) => c.endpoint),
      );
      assert.equal(endpoints.size, 3);
      assert.equal(persistent.TLS.handshakes.repeats, 0);
      assert.equal(persistent.TLS.handshakes.full, 8); // two discovery sockets plus 2 x 3 primaries
      for (const server of Object.values(persistent.TLS.servers))
        assert.equal(server.tls_config["tls-groups"], group);
      const reconnect = (
        await bench(servers[0], [...options, "--reconnect-interval=20"])
      ).result;
      checkTls(reconnect, group);
      assert.ok(reconnect.TLS.handshakes.full > 8);
      assert.ok(reconnect.TLS.handshakes.reconnect_latency.samples > 0);
      const kill = setTimeout(() => {
        void Promise.all(
          servers.map((server) =>
            server.client.sendCommand([
              "CLIENT",
              "KILL",
              "TYPE",
              "normal",
              "SKIPME",
              "yes",
            ]),
          ),
        );
      }, 250);
      let recovered;
      try {
        recovered = (await bench(servers[0], [...options, "--test-time=0.6"]))
          .result;
      } finally {
        clearTimeout(kill);
      }
      checkTls(recovered, group);
      assert.ok(recovered.TLS.handshakes.transport_errors > 0);
      assert.ok(recovered.TLS.handshakes.reconnect_latency.samples > 0);
      // A lazy shard with an incompatible group must not silently fall back.
      await servers[2].client.configSet(
        "tls-groups",
        group === "X25519" ? "X25519MLKEM768" : "X25519",
      );
      const mismatch = (await bench(servers[0], options, false)).result;
      assert.ok(mismatch.TLS.handshakes.failed > 0);
    } finally {
      for (const server of servers)
        if (server.client.isOpen) await server.client.disconnect();
    }
  });
}

test("Redis AUTH rejection remains separate from a successful TLS handshake", async () => {
  const server = await start("X25519");
  try {
    await server.client.configSet("requirepass", "fixture-secret");
    const { result } = await bench(
      server,
      [...tlsArgs("X25519"), "-a=wrong-fixture-password"],
      false,
    );
    assert.equal(result.Status, "failed");
    assert.equal(result.TLS.handshakes.full, 1);
    assert.equal(result.TLS.handshakes.failed, 0);
    assert.equal(result.TLS.handshakes.redis_errors, 1);
  } finally {
    await server.client.disconnect();
  }
});

test("unplanned server-side disconnects are measured on recovery", async () => {
  const server = await start("X25519");
  let busy = false;
  try {
    const killer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await server.client.sendCommand([
          "CLIENT",
          "KILL",
          "TYPE",
          "normal",
          "SKIPME",
          "yes",
        ]);
      } catch {
      } finally {
        busy = false;
      }
    }, 75);
    let result;
    try {
      result = (
        await bench(server, [
          ...tlsArgs("X25519"),
          "--read-only",
          "--test-time=0.6",
        ])
      ).result;
    } finally {
      clearInterval(killer);
    }
    checkTls(result, "X25519");
    assert.ok(result.TLS.handshakes.transport_errors > 0);
    assert.ok(result.TLS.handshakes.reconnect_latency.samples > 0);
    assert.equal(result.TLS.handshakes.redis_errors, 0);
  } finally {
    await server.client.disconnect();
  }
});

test("mutual TLS and encrypted client keys work without logging the passphrase", async () => {
  const secret = "fixture-encrypted-key-passphrase";
  const encrypted = path.join(fixture.dir, "encrypted.key");
  execFileSync(
    process.env.OPENSSL || "openssl",
    [
      "pkey",
      "-in",
      path.join(fixture.dir, "server.key"),
      "-aes-256-cbc",
      "-passout",
      `pass:${secret}`,
      "-out",
      encrypted,
    ],
    { env: { ...process.env, OPENSSL_CONF: "/dev/null" }, stdio: "pipe" },
  );
  const server = await start("X25519", ["--tls-auth-clients", "yes"]);
  try {
    const options = [
      ...tlsArgs("X25519"),
      "--read-only",
      `--tls-cert=${path.join(fixture.dir, "server.crt")}`,
      `--tls-key=${encrypted}`,
      `--tls-key-passphrase=${secret}`,
      "--measure-rtt-latency=false",
    ];
    const { result, logs } = await bench(server, options);
    checkTls(result, "X25519");
    assert.equal(result.RTTSummary, undefined);
    assert.ok(!logs.includes(secret));
    assert.ok(!JSON.stringify(result).includes(secret));
    const failure = await bench(
      server,
      [...options, "--tls-key-passphrase=wrong-fixture-passphrase"],
      false,
    );
    assert.ok(!failure.logs.includes("wrong-fixture-passphrase"));
  } finally {
    await server.client.disconnect();
  }
});
