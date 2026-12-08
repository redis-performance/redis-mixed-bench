const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const tls = require("node:tls");
const net = require("node:net");
const { once } = require("node:events");
const { certificates } = require("./fixtures.cjs");
const { TlsBenchmark, tlsSettings } = require("../../dist/lib/tlsBenchmark");
const fixture = certificates();
const fs = require("node:fs");
const path = require("node:path");
const { X509Certificate } = require("node:crypto");
after(fixture.cleanup);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const args = (extra = {}) => ({
  tls: true,
  "tls-protocols": "TLSv1.3",
  "tls-groups": "X25519",
  "tls-ciphersuites": "TLS_AES_128_GCM_SHA256",
  "tls-servername": "",
  "tls-session-reuse": false,
  "print-percentiles": "50,99,99.9,100",
  "reject-unauthorized": true,
  "environment-file": "",
  ...extra,
});
async function server(group) {
  const server = tls.createServer(
    {
      ...fixture,
      ecdhCurve: group,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
    },
    (socket) => {
      socket.on("error", () => {});
      socket.write("hello");
    },
  );
  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}
async function connect(observer, settings, port, id = "worker-0") {
  const socket = tls.connect(
    observer.tag(
      { host: "127.0.0.1", port, ca: fixture.ca, ...tlsSettings(settings) },
      id,
    ),
  );
  socket.on("data", () => {});
  await once(socket, "secureConnect");
  observer.assertValid();
  await delay(20);
  socket.destroy();
  await once(socket, "close");
}

test("runtime rejects unsupported controls before connection", () => {
  assert.throws(() => tlsSettings(args({ tls: false })));
  assert.throws(() => tlsSettings(args({ "tls-protocols": "TLSv1.2" })));
  assert.throws(() => tlsSettings(args({ "tls-groups": "made-up-group" })));
  assert.throws(() =>
    tlsSettings(args({ "tls-groups": "X25519:X25519MLKEM768" })),
  );
  assert.throws(() => tlsSettings(args({ "tls-ciphersuites": "BOGUS" })));
});

for (const group of ["X25519", "X25519MLKEM768"]) {
  test(`${group}: actual group, certificate, full/resumed sessions and scoped restoration`, async () => {
    const settings = args({ "tls-groups": group, "tls-session-reuse": true });
    const s = await server(group);
    const file = path.join(fixture.dir, `${group}-evidence.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        tls_group_evidence: [
          {
            endpoint: `127.0.0.1:${s.address().port}`,
            certificate_sha256: new X509Certificate(fixture.cert)
              .fingerprint256,
            protocol: "TLSv1.3",
            ciphersuite: "TLS_AES_128_GCM_SHA256",
            group,
            source: "independent local server configuration",
            observed_at: new Date().toISOString(),
            evidence: `tls.createServer ecdhCurve=${group}; incompatible pair tested separately`,
          },
        ],
      }),
    );
    settings["environment-file"] = file;
    const observer = new TlsBenchmark(settings);
    const original = tls.connect;
    observer.install();
    try {
      await connect(observer, settings, s.address().port);
      await connect(observer, settings, s.address().port);
      const summary = observer.summary();
      assert.equal(summary.handshakes.full, 1);
      assert.equal(summary.handshakes.resumed, 1);
      assert.equal(summary.handshakes.latency.samples, 2);
      assert.equal(summary.handshakes.reconnect_latency.samples, 1);
      if (summary.actual_connections[0].group === "unavailable")
        assert.equal(summary.actual_connections[0].group_evidence.group, group);
      else assert.equal(summary.actual_connections[0].group, group);
      assert.equal(
        summary.actual_connections[0].certificate_key_algorithm,
        "rsa",
      );
      assert.equal(summary.actual_connections[0].authorized, true);
      assert.equal(summary.actual_connections[0].protocol, "TLSv1.3");
    } finally {
      observer.finish();
      s.close();
    }
    assert.equal(tls.connect, original);
  });
}

test("group mismatch is a failed handshake; TCP refusal is not a TLS attempt", async () => {
  const s = await server("X25519");
  const settings = args({ "tls-groups": "X25519MLKEM768" });
  const observer = new TlsBenchmark(settings);
  observer.install();
  try {
    await assert.rejects(connect(observer, settings, s.address().port));
    assert.equal(observer.summary().handshakes.failed, 1);
    assert.equal(observer.summary().handshakes.latency.samples, 0);
    const port = s.address().port;
    await new Promise((resolve) => s.close(resolve));
    await assert.rejects(connect(observer, settings, port));
    const summary = observer.summary().handshakes;
    assert.equal(summary.attempts, 1);
    assert.equal(summary.tcp_failures, 1);
    assert.equal(summary.failed, 1);
  } finally {
    observer.finish();
    s.close();
  }
});

test("timing includes delayed TLS, excludes later application work; unfinished attempts counted once", async () => {
  const upstream = await server("X25519");
  const peers = new Set();
  const proxy = net.createServer((socket) => {
    peers.add(socket);
    socket.on("error", () => {});
    setTimeout(() => {
      if (socket.destroyed) return;
      const remote = net.connect(upstream.address().port, "127.0.0.1");
      peers.add(remote);
      remote.on("error", () => {});
      socket.pipe(remote).pipe(socket);
    }, 100);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const settings = args();
  const observer = new TlsBenchmark(settings);
  observer.install();
  try {
    await connect(observer, settings, proxy.address().port);
    const latency = observer.summary().handshakes.latency.max_us;
    assert.ok(latency >= 90000, `expected >=90ms, got ${latency}us`);
    await delay(100);
    assert.equal(observer.summary().handshakes.latency.max_us, latency);
    const socket = tls.connect(
      observer.tag(
        {
          host: "127.0.0.1",
          port: proxy.address().port,
          ca: fixture.ca,
          ...tlsSettings(settings),
        },
        "worker-1",
      ),
    );
    socket.on("error", () => {});
    await once(socket, "connect");
    observer.finish();
    await delay(5);
    const summary = observer.summary().handshakes;
    assert.equal(summary.unfinished, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.latency.samples, 1);
  } finally {
    observer.finish();
    for (const p of peers) p.destroy();
    proxy.close();
    upstream.close();
  }
});

test("unavailable group needs matching independent evidence; request is never reported as actual", async () => {
  const s = await server("X25519");
  const original = tls.TLSSocket.prototype.getEphemeralKeyInfo;
  tls.TLSSocket.prototype.getEphemeralKeyInfo = () => ({});
  try {
    const entry = {
      endpoint: `127.0.0.1:${s.address().port}`,
      certificate_sha256: new X509Certificate(fixture.cert).fingerprint256,
      protocol: "TLSv1.3",
      ciphersuite: "TLS_AES_128_GCM_SHA256",
      group: "X25519",
      source: "independent fixture TLS server configuration",
      observed_at: new Date().toISOString(),
      evidence: "single group X25519",
    };
    for (const change of [
      null,
      { endpoint: "elsewhere:1" },
      { certificate_sha256: "wrong" },
      { group: "X25519MLKEM768" },
      { protocol: "TLSv1.2" },
      {},
    ]) {
      const file = path.join(fixture.dir, "bound-evidence.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          tls_group_evidence: change === null ? [] : [{ ...entry, ...change }],
        }),
      );
      const settings = args({ "environment-file": file });
      const observer = new TlsBenchmark(settings);
      observer.install();
      try {
        if (change && !Object.keys(change).length) {
          await connect(observer, settings, s.address().port);
          assert.equal(
            observer.summary().actual_connections[0].group,
            "unavailable",
          );
          assert.deepEqual(
            observer.summary().actual_connections[0].group_evidence,
            entry,
          );
        } else
          await assert.rejects(
            connect(observer, settings, s.address().port),
            /independent evidence/,
          );
      } finally {
        observer.finish();
      }
    }
  } finally {
    tls.TLSSocket.prototype.getEphemeralKeyInfo = original;
    s.close();
  }
});

test("handshake timing excludes delayed Redis AUTH and ignores untagged TLS sockets", async () => {
  const { createClient } = require("redis");
  const s = tls.createServer(
    {
      ...fixture,
      ecdhCurve: "X25519",
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
    },
    (socket) => {
      socket.on("error", () => {});
      socket.once("data", () =>
        setTimeout(() => {
          if (!socket.destroyed) socket.write("+OK\r\n");
        }, 180),
      );
    },
  );
  s.on("tlsClientError", () => {});
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const settings = args();
  const observer = new TlsBenchmark(settings);
  observer.install();
  const options = {
    host: "127.0.0.1",
    port: s.address().port,
    ca: fixture.ca,
    ...tlsSettings(settings),
  };
  const client = createClient({
    socket: observer.tag(
      { ...options, tls: true, reconnectStrategy: false },
      "worker-0",
    ),
    password: "fixture-only",
    disableClientInfo: true,
  });
  client.on("error", () => {});
  try {
    const begin = performance.now();
    await client.connect();
    const elapsed = performance.now() - begin;
    observer.assertValid();
    const handshakeMs = observer.summary().handshakes.latency.max_us / 1000;
    assert.ok(elapsed - handshakeMs >= 150);
    const untagged = tls.connect(options);
    untagged.on("error", () => {});
    await once(untagged, "secureConnect");
    untagged.destroy();
    assert.equal(observer.summary().handshakes.attempts, 1);
  } finally {
    if (client.isOpen) await client.disconnect();
    observer.finish();
    s.close();
  }
});
