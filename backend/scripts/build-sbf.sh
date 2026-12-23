#!/usr/bin/env bash
# Builds a compiled Piet crate into an sBPF executable in a fresh directory.
#   build-sbf.sh <crate-dir> <out-dir>
# Writes <out-dir>/piet_program.so and <out-dir>/build-info.json.
# Linux or WSL only (Solana platform tools are not supported on native Windows).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../toolchain.env
source "$here/../toolchain.env"
[ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

crate="$(cd "$1" && pwd)"; mkdir -p "$2"; out="$(cd "$2" && pwd)"

have_cli="$(solana --version | awk '{print $2}')"
have_sbf="$(cargo-build-sbf --version | awk 'NR==1{print $2}')"
if [ "$have_cli" != "$SOLANA_CLI_VERSION" ] || [ "$have_sbf" != "$CARGO_BUILD_SBF_VERSION" ]; then
  echo "Toolchain mismatch: solana $have_cli (want $SOLANA_CLI_VERSION), cargo-build-sbf $have_sbf (want $CARGO_BUILD_SBF_VERSION)" >&2
  [ "${PIET_ALLOW_TOOLCHAIN_MISMATCH:-}" = 1 ] || exit 3
fi

work="$(mktemp -d /tmp/piet-sbf.XXXXXXXX)"
trap 'rm -rf "$work"' EXIT
cp -R "$crate/." "$work/"
cd "$work"
# Fixed environment: no incremental state, stable source paths in the binary.
export CARGO_INCREMENTAL=0 SOURCE_DATE_EPOCH=0 CARGO_TARGET_DIR="$work/target"
cargo-build-sbf --tools-version "$PLATFORM_TOOLS_VERSION" --arch "$SBF_ARCH" -- --locked --offline >"$work/build.log" 2>&1 || { cat "$work/build.log" >&2; exit 1; }

so="$(ls "$work"/target/deploy/*.so | head -1)"
cp "$so" "$out/piet_program.so"
cp "$work/build.log" "$out/build.log"
rustc_sbf="$(ls -d "$HOME"/.cache/solana/"$PLATFORM_TOOLS_VERSION"/platform-tools/rust/bin 2>/dev/null | head -1)"
rustc_ver="$("$rustc_sbf/rustc" --version 2>/dev/null || echo unknown)"
cat >"$out/build-info.json" <<EOF
{
  "solanaCli": "$have_cli",
  "cargoBuildSbf": "$have_sbf",
  "platformTools": "$PLATFORM_TOOLS_VERSION",
  "sbfArch": "$SBF_ARCH",
  "rustc": "$rustc_ver",
  "command": "cargo-build-sbf --tools-version $PLATFORM_TOOLS_VERSION --arch $SBF_ARCH -- --locked --offline",
  "generatedRsSha256": "$( [ -f src/generated.rs ] && sha256sum src/generated.rs | cut -d' ' -f1 || echo none)",
  "executableSha256": "$(sha256sum "$so" | cut -d' ' -f1)",
  "executableBytes": $(stat -c %s "$so")
}
EOF
echo "$(sha256sum "$so" | cut -d' ' -f1)  $out/piet_program.so"
