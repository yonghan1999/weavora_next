#!/usr/bin/env bash
# cc-rs supplies a Rust target triple. Zig uses the same triples without the vendor.
set -euo pipefail
case "$TARGET" in
  x86_64-unknown-linux-musl|aarch64-unknown-linux-musl) ;;
  *) echo "Unsupported C build target: $TARGET" >&2; exit 1 ;;
esac
flags=()
for flag in "$@"; do
  if [[ $flag != --target=* ]]; then flags+=("$flag"); fi
done
exec zig cc -target "${TARGET/-unknown/}" "${flags[@]}"
