# Classical and hybrid TLS benchmarking

This implements the TLS comparison and handshake reporting capabilities described in
[memtier 2.6.2](https://github.com/redis/memtier_benchmark/blob/2.6.2/README.md#measuring-classical-and-post-quantum-tls)
for this tool's SET/GET/HSET/HGET workload. It is not a memtier command-line or JSON
format implementation. Plaintext remains the default. Ordinary `--tls` retains
Node's protocol, group and cipher defaults and now reports actual handshakes.

## Existing server: read-only comparison

Use an endpoint you are authorized to load. These commands do not prepare, delete
or write keys. They send GET/HGET, plus read-only INFO and CONFIG GET for metadata.
Existing keys need the types implied by `PREFIX:string:N` / `PREFIX:hash:N` and the
hash field `PREFIX:field`. Missing keys are valid reads; `--hit-rate` cannot control
existing-server hits in read-only mode. Avoid an existing prefix with incompatible
types. Authentication uses `--user` and `--a`; mutual TLS uses `--tls-cert` and
`--tls-key`. Passphrases, keys and Redis passwords are excluded from result metadata.
Credentials in command-line arguments can still be visible to local process tools.

```sh
npm run build
host=redis.example.com
port=6380
ca=/path/to/redis-ca.pem

node dist/bin/bench-mixed.js --host="$host" --port="$port" \
  --tls --tls-ca="$ca" --tls-servername="$host" \
  --tls-protocols=TLSv1.3 --tls-groups=X25519 \
  --tls-ciphersuites=TLS_AES_128_GCM_SHA256 \
  --read-only --clients=4 --keys-count=16384 --rand-seed=12345 \
  --test-time=30 --json-out-file=classical.json

node dist/bin/bench-mixed.js --host="$host" --port="$port" \
  --tls --tls-ca="$ca" --tls-servername="$host" \
  --tls-protocols=TLSv1.3 --tls-groups=X25519MLKEM768 \
  --tls-ciphersuites=TLS_AES_128_GCM_SHA256 \
  --read-only --clients=4 --keys-count=16384 --rand-seed=12345 \
  --test-time=30 --json-out-file=hybrid.json
```

Keep the endpoint, verified classical certificate (e.g. RSA or ECDSA), suite,
seed, payload, clients, key space, rate limit, session policy and topology fixed.
Compare `TLS.actual_connections`, including certificate fingerprints, rather than
assuming that a requested setting was negotiated. X25519MLKEM768 is a hybrid
X25519 plus ML-KEM-768 key exchange; it does not imply a post-quantum certificate.
For the original mixed write workload, omit `--read-only` **only on a disposable
benchmark key space**: preparation deletes string keys and hash fields and then
populates them before running equal-probability SET/GET/HSET/HGET commands.

For controlled reconnects, add `--reconnect-interval=10` to both commands and use
new filenames. Each worker disconnects after ten successful commands and reconnects
before its next command. `0` (default) keeps connections persistent. The default
client does not cache TLS sessions, so these normally produce full handshakes.
`--tls-session-reuse` explicitly caches session tickets per worker, connection role
and endpoint; check the observed `resumed` count, since tickets do not guarantee
resumption. Tickets are kept only in memory and never exported.

For a cluster, add `--oss-cluster-api-distribute-subscribers` to both runs. All
advertised primary TLS endpoints must be reachable and their certificates must
validate. `--tls-servername` applies the same SNI/identity to every node; omit it
when certificates identify each advertised address. node-redis verifies hostname
or IP as well as the CA chain. Replicas, Sentinel, Unix sockets and proxies with
additional routing rules are not new supported topologies in this change.

## Runtime control and independent evidence

`--tls-protocols=TLSv1.3` sets **both** minimum and maximum versions on standalone,
cluster discovery, lazy primary, rediscovery and recovery sockets. Controlled runs
require certificate verification. `--tls-groups` accepts one literal group, not a
fallback list. `tls.createSecureContext()` probes that name against the **running**
Node/OpenSSL, not the TypeScript declarations or a system `openssl` executable.
Unsupported names and suites fail before key preparation. The actual protocol,
AEAD and group are checked as well. If a full handshake's group is unavailable,
the controlled run requires matching independent evidence described below; otherwise it fails. The actual field remains `unavailable`.
A resumed handshake may omit a group; its ticket originated in the same worker's
verified connection with the same options.

Node 24.11.1 / OpenSSL 3.5.4 supports both offers but omits the hybrid group
from its API; its hybrid runs use independent server evidence. Node 24.23.0 /
OpenSSL 3.5.9 exposes both negotiated names. Node 18+ remains the general runtime
requirement; older crypto libraries may support only classical groups. Merely upgrading `@types/node` changes nothing.
Do not use an unrestricted endpoint as a workaround for an unsupported group.
This implementation provides direct client control, **not an automatic
server-restriction fallback**. On a runtime without that control, upgrade the
runtime for a controlled run. An ordinary TLS run against an independently
single-group-restricted server may supply external evidence, but remains labelled
as an ordinary run and must not be presented as a client-verified group comparison.

For a directly connected Redis TLS server, independently inspect its existing
configuration (these are read-only commands):

```sh
redis-cli -h "$host" -p "$port" --tls --cacert "$ca" CONFIG GET tls-groups
redis-cli -h "$host" -p "$port" --tls --cacert "$ca" CONFIG GET tls-protocols
redis-cli -h "$host" -p "$port" --tls --cacert "$ca" CONFIG GET tls-ciphersuites
redis-cli -h "$host" -p "$port" --tls --cacert "$ca" CONFIG GET tls-session-caching
redis-cli -h "$host" -p "$port" --tls --cacert "$ca" INFO server
```

An empty `tls-groups` reply does not verify group support or restriction. The
published Redis 8.8.0 image inspected during development rejected `tls-groups`;
version numbers alone are insufficient. Our test fixture builds an unmodified,
pinned Redis source snapshot that accepts the directive, checks its configuration,
and proves each restriction with positive and incompatible-group handshakes.
For a TLS proxy, Redis CONFIG is not evidence about the TLS terminator: collect the
proxy configuration or handshake capture instead. A system OpenSSL binary is not
proof of which crypto library/provider a separately linked Node or Redis uses.

`--environment-file=FILE` embeds an operator-supplied JSON object under
`TLS.external_evidence`, explicitly labelled as external evidence. Use it for
server build/source IDs, linkage checks, provider enumeration from the actual
server build, architecture/toolchain, certificate signature details, server session
policy, and per-endpoint configuration/capture provenance and collection times.
For a runtime that accepts group control but omits the actual group name, include
`tls_group_evidence` entries bound to **every** endpoint and certificate used,
including cluster discovery and lazy primaries:

```json
{
  "tls_group_evidence": [{
    "endpoint": "redis.example.com:6380",
    "certificate_sha256": "AA:BB:...actual SHA-256 certificate fingerprint...",
    "protocol": "TLSv1.3",
    "ciphersuite": "TLS_AES_128_GCM_SHA256",
    "group": "X25519MLKEM768",
    "observed_at": "2026-12-08T12:00:00Z",
    "source": "direct endpoint CONFIG GET and independent incompatible-group probe",
    "evidence": "paste the actual collected evidence here"
  }]
}
```

The runner checks these bindings and requires source, timestamp and evidence text;
it does not authenticate the file or re-execute its assertions. Collect it
independently, keep it current, and retain the original capture/configuration output.
A matching entry is included as `group_evidence` beside the actual `unavailable`
value. It never overrides an observed conflicting group. Single-group client
control remains enforced; this is evidence support, not a way to bypass an
unsupported client crypto library. Session resumption is allowed only after the
same worker has obtained a ticket under its configured controls.

Do not put credentials in this file. The runner automatically records Node,
node-redis, OpenSSL, platform, architecture, FIPS state, workload and actual peer
certificate public-key algorithm/fingerprint. It attempts INFO server and a narrow
CONFIG GET on currently open connections outside the measured workload. ACL denial
is recorded as unavailable. Node does not expose loaded providers or its compiler;
Redis may not expose its OpenSSL version/provider. These remain **unavailable**,
never guessed from an executable found in PATH. Connections that have already
closed or disappeared may have handshake metadata without server INFO metadata.

## Reading results

Every TLS run produces a `TLS` JSON block and a console summary, even when command
RTT measurement is disabled. The observer sits at node-redis 4's actual
`tls.connect(options)` path; a symbol scopes it to this run's sockets. It restores
the original function on shutdown and leaves unrelated TLS connections alone.
This adapter relies on node-redis 4's implementation and must be retested if that
client library changes its socket construction. No new dependency is required.

Timing uses a monotonic clock, starting at TCP's `connect` event (before TLS starts)
and ending at `secureConnect`, including certificate verification. It excludes DNS,
TCP establishment, AUTH, cluster discovery replies and command latency. This is
wall-clock elapsed handshake time, including event-loop scheduling, not crypto CPU
time. Preparation and discovery handshakes are included and their observations are
labelled. A default mixed standalone run with two workers has three initial
handshakes: one preparation connection plus two workers. Read-only mode has two.
A healthy read-only three-primary cluster with two workers has eight: two discovery
sockets plus six lazy primary sockets. Do not equate worker count with socket count.

`TLS.handshakes` contains full, resumed, failed and unfinished TLS counts, attempts,
TCP failures, post-handshake transport errors, and Redis error replies. A TCP refusal
is not a TLS attempt. Failed/unfinished handshakes do not contribute latency samples.
AUTH rejection can follow a successful TLS handshake. Some transport closures do
not provide a detailed error code; only observable events are classified. Counts
are not inferred from Redis `ready` or logical connect calls. Controlled handshake
failures make the run fail with a nonzero exit and `Status: failed` JSON; recovery
from an established connection loss is still observed. Use
`--max-reconnect-attempts=N` to bound TCP recovery retries (`0` retains unlimited
recovery); initial controlled connection failures terminate immediately.

Successful rows include `samples`, the unrounded `max_us`, and configurable
`percentiles_us` (`--print-percentiles=50,99,99.9,99.99,100`). For p below 100, a
percentile is `null` until `samples * (100-p)/100 >= 1`: p99 needs 100 observations,
p99.9 needs 1,000. Empty rows have a null maximum and percentiles. p100 is available
for any nonempty row, but uses HDR rounding; `max_us` preserves the raw maximum.
These minimum sample counts do not guarantee statistically stable tails.

`intervals.seconds` contains only seconds with handshake outcomes, relative to
`started_at` (before preparation). Outcomes are assigned to their completion second.
It retains the 60-second window ending at the last outcome, and reports evicted
outcomes under `earlier_outcomes`. Whole-run counters/histograms retain all outcomes.
Each row has separate successful-handshake and successful-reconnect distributions;
each applies percentile eligibility to its own sample count. A repeat is another
attempt for the same worker, role (discovery or data) and endpoint, including planned
pool rebuilds, rediscovery and recovery. The first connection to a new endpoint is
initial. A cluster pool rebuild opens multiple sockets, not one. These are final
sparse buckets, not streaming per-second TLS display or memtier-compatible HDR export.

Workers use independent `seed:worker-index` PRNG streams so TLS/session/cluster
internal randomness cannot change command selection. Each worker's sequence is
repeatable; time-based runs can complete different prefixes, and concurrency still
changes command interleaving. This improves fixed-seed comparisons but changes the
exact sequence from the historical shared global PRNG. Default command proportions,
key naming, payload and topology are unchanged. Initial preparation is still outside
command throughput, while planned reconnect costs are included in workload time.

## Reproducing validation locally

The tests generate a fresh RSA CA and signed certificate per process and start
only disposable local Redis servers. They include the required two-client,
five-second smoke test. No certificates, keys, build products or result dumps are
committed. The Docker fixture pins Node, OpenSSL 3.5.7 and Redis source commit
`58954a2c900ad7456b1e65365e450a059faee9e4`; it is a test build, not a proposed Redis
release or a change to the Redis repository.

```sh
docker build -t redis-mixed-bench-tls-test -f tests/tls/Dockerfile .
docker run --rm redis-mixed-bench-tls-test
```

Alternatively, with Node and an independently built Redis/OpenSSL:

```sh
npm ci
OPENSSL=/path/to/openssl REDIS_SERVER=/path/to/redis-server npm run test:tls
```

See [validation results](tls-validation.md) for the tested environments and limits.
