# TLS validation record

Validated locally on 2026-12-08. No cloud benchmark resources were used and no
changes were made to the upstream Redis repository. The test source is the
unmodified archive pinned in `tests/tls/Dockerfile`.

| Client environment | Server build | Result |
| --- | --- | --- |
| Docker Linux arm64, Node 24.11.1, Node OpenSSL 3.5.4 | Redis source `58954a2c900ad7456b1e65365e450a059faee9e4`, static OpenSSL 3.5.7, GCC 12.2.0, libc allocator | 19/19 tests passed |
| Native Darwin arm64, Node 24.23.0, Node OpenSSL 3.5.9 | Same Redis source, static OpenSSL 3.5.7, Apple Clang 21.0.0, libc allocator | 19/19 tests passed |
| Docker Linux arm64, Node 18.20.8, Node OpenSSL 3.0.16 | Same Docker server build | Three selected compatibility tests passed: plaintext five-second smoke, ordinary TLS, invalid runtime controls. Hybrid group explicitly unsupported. This was not a full hybrid matrix. |

The Redis snapshot reports `redis_version=255.255.255`, not a released Redis
version. Archive builds report a zero Git SHA; the pinned source hash and verified
archive checksum identify the source. Server OpenSSL build/provider inspection
reported OpenSSL 3.5.7 and the default provider 3.5.7. Linux `ldd` showed no dynamic
libssl/libcrypto dependency, consistent with the fixture's static linkage.
Provider enumeration is independent build evidence, not a provider API inside
Redis or Node. Their runtime JSON provider fields remain unavailable.

Both group variants use one per-process test CA, the identical RSA-2048 signed
certificate, exact TLS 1.3 and `TLS_AES_128_GCM_SHA256`. Tests read the disposable
server's `tls-groups` setting and exercise incompatible peers. Node 24.23.0 exposes
both negotiated names. Node 24.11.1 omits the hybrid name: those runs retain
`group: unavailable` and attach the independently collected, endpoint/certificate
bound server restriction evidence. The test does not substitute the requested name
into an actual field.

Validated behavior:

- Standalone persistent mixed workloads and read-only planned reconnects with both
  groups; full handshakes by default and actual resumed handshakes with ticket reuse.
- Three-primary TLS clusters with seed discovery, lazy primary connections, pool
  reconnects, forced server-side disconnect recovery, and incompatible lazy shards.
- Persistent initial counts: three for two-worker mixed standalone runs; two for
  read-only standalone; eight for two-worker, three-primary read-only clusters.
- Exact protocol/suite and certificate checks; trust, group and TLS 1.2-only server
  mismatches fail. Invalid/empty/automatic/list group settings and malformed
  percentiles fail explicitly. Bad AUTH is a Redis error after a successful TLS
  handshake; a TCP refusal is not a TLS attempt.
- Per-run CA fixtures, mutual TLS and encrypted client keys; passphrases absent
  from success/failure logs and exported results. Handshake reporting stays active
  with command RTT collection disabled.
- Real socket timing includes a deliberate TLS delay and excludes a delayed Redis
  AUTH reply. Untagged TLS sockets are ignored and the adapter is restored.
- Unfinished handshake cancellation, sample-aware percentiles, raw maximum,
  reconnect-only samples, sparse seconds and window eviction accounting.
- Missing/mismatched endpoint, certificate, protocol or group evidence cannot fill
  an unavailable actual group; successful evidence still leaves that field unavailable.
- TypeScript strict build, formatting and diff checks; the required local Redis
  two-client five-second smoke test is part of the integration suite.

These are correctness/compatibility checks, not performance conclusions about the
relative speed of classical and hybrid key exchange. The short loopback runs,
virtualization and concurrent local work are unsuitable for general performance
claims. Repeat longer paired runs on the target deployment for latency comparisons.

Remaining boundaries are documented in [TLS benchmarking](tls-benchmarking.md):
node-redis 4 adapter dependence; externally supplied evidence is bound and labelled
but not authenticated or refreshed; unavailable provider/compiler metadata; final
60-second sparse bucket retention rather than live TLS display or memtier HDR/JSON
compatibility; and no new Sentinel/replica/Unix-socket topology support. General
Node 18 support does not imply hybrid crypto support. Existing command latency
histograms remain separate from the new handshake histograms.
