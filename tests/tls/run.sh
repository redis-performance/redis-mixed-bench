#!/bin/sh
set -eu
# Provider evidence comes from the same statically linked OpenSSL build as Redis.
"$OPENSSL" version -a
OPENSSL_CONF=/dev/null "$OPENSSL" list -providers
"$REDIS_SERVER" --version
ldd "$REDIS_SERVER"
cc --version
node -p 'JSON.stringify({versions: process.versions, arch: process.arch, platform: process.platform})'
node --test tests/tls/*.test.cjs
