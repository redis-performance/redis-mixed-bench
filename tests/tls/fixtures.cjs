const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function certificates() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mixed-tls-"));
  const openssl = process.env.OPENSSL || "openssl";
  const run = (args) =>
    execFileSync(openssl, args, {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, OPENSSL_CONF: "/dev/null" },
    });
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-days",
    "1",
    "-subj",
    "/CN=Mixed bench test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  run([
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "server.key",
    "-out",
    "server.csr",
    "-subj",
    "/CN=localhost",
  ]);
  fs.writeFileSync(
    path.join(dir, "extensions"),
    "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n",
  );
  run([
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "server.crt",
    "-days",
    "1",
    "-extfile",
    "extensions",
  ]);
  return {
    dir,
    key: fs.readFileSync(path.join(dir, "server.key")),
    cert: fs.readFileSync(path.join(dir, "server.crt")),
    ca: fs.readFileSync(path.join(dir, "ca.crt")),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
module.exports = { certificates };
