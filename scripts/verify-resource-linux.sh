#!/usr/bin/env bash
# Normal-Linux handoff for an already compiled, disposable RCM checkout.
# Tests only loopback and disposable test files. Never start a production server.
set -euo pipefail
(( EUID != 0 )) || { printf 'Run as a normal non-root UID, not as root.\n' >&2; exit 2; }
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$root"
command -v node >/dev/null
test -f dist/tests/isolated-mcp.test.js
test -f node_modules/@modelcontextprotocol/sdk/package.json
umask 077
# Keep socket paths short; tests also execute fixtures, so avoid noexec tmpfs.
scratch=$(mktemp -d /tmp/rcmqa.XXXXXX)
trap 'rm -rf --one-file-system -- "$scratch"' EXIT
export TMPDIR=$scratch
export RCM_TEST_BWRAP=1
printf 'Node '; node --version
printf 'Bubblewrap '; bwrap --version
stat -f -c 'TMPDIR type %T' "$TMPDIR"
node dist/tests/verify-mcp-compat.js
node --test tests/disk-recovery.mjs tests/disposable-cache.mjs \
  dist/tests/disk-admission.test.js dist/tests/workspace-lifecycle.test.js \
  dist/tests/runtime-artifacts.test.js dist/tests/isolated-mcp.test.js
node tests/disk-enospc-probe.mjs
if [[ ${1-} == --full ]]; then
  node --test-concurrency=2 --test dist/tests/*.test.js tests/disk-recovery.mjs tests/disposable-cache.mjs
fi
