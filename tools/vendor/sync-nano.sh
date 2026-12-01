#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
#
# Vendor nano's single-process FS dispatcher (test/lib/harness-fs.mjs) and the
# files it imports, verbatim, at their nano paths under tools/vendor/nano/, and
# record them in PINNED.md. The conformance runner (tools/nano-conformance.mjs)
# uses them, so it answers the guest exactly as nano's own harness does.
#
#   bash tools/vendor/sync-nano.sh <nano tag>    re-vendor at a nano release
#   bash tools/vendor/sync-nano.sh --check       the vendored files are that release's
set -euo pipefail
cd "$(dirname "$0")"
FILES=(
  test/lib/harness-fs.mjs
  runners/riscv/host/vectored.mjs
  runners/riscv/host/utimens.mjs
  runners/riscv/host/statfs.mjs
  kernel/vfs/memfs.mjs
  kernel/errno.mjs
)
sha() { node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
fetch() { curl -fsSL --retry 4 "https://raw.githubusercontent.com/userland-run/nano/$1/$2" -o "$3"; }

if [ "${1:-}" = "--check" ]; then
  ref=$(sed -n 's/^nano ref: `\(.*\)`$/\1/p' PINNED.md)
  [ -n "$ref" ] || { echo "PINNED.md names no nano ref" >&2; exit 2; }
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  bad=0
  for f in "${FILES[@]}"; do
    fetch "$ref" "$f" "$tmp/x"
    if ! cmp -s "$tmp/x" "nano/$f"; then echo "tools/vendor/nano/$f differs from nano $ref:$f" >&2; bad=1; fi
  done
  [ $bad = 0 ] && echo "vendored nano files match nano $ref"
  exit $bad
fi

ref="${1:?usage: sync-nano.sh <nano tag> | --check}"
for f in "${FILES[@]}"; do
  mkdir -p "nano/$(dirname "$f")"
  fetch "$ref" "$f" "nano/$f"
done
{
  echo "# Vendored from userland-run/nano"
  echo
  echo "The conformance runner (\`tools/nano-conformance.mjs\`) answers the guest's"
  echo "forwarded syscalls with nano's own single-process dispatcher and MemFS, copied"
  echo "verbatim at their nano paths under \`nano/\`. Re-sync at every nano release the"
  echo "runtime lock (\`tools/nano-runtime.lock.json\` \`elf\`) moves to, and re-pin"
  echo "\`tools/nano-syscalls.json\`:"
  echo
  echo '    bash tools/vendor/sync-nano.sh v1.2.3'
  echo
  echo "nano ref: \`$ref\`"
  echo
  echo "| file | sha256 |"
  echo "|------|--------|"
  for f in "${FILES[@]}"; do echo "| nano/$f | $(sha "nano/$f") |"; done
} > PINNED.md
echo "vendored ${#FILES[@]} files from nano $ref"
