#!/usr/bin/env bash
# scripts/release.sh — Automated, drift-proof release helper for Tokenbar CLI (`tokenbar-me/cli`).
#
# Updates scripts/install.sh, scripts/install.ps1, scripts/build-release.sh, and
# internal/client/http.go (single-SSOT Go fallback constant), builds all 6 static
# CGO_ENABLED=0 deterministic archives (darwin/linux .tar.gz + windows .zip) + SHA256SUMS,
# updates Formula/tokenbar.rb checksums, and runs `go test -race -count=1 ./...`
# (including TestReleaseVersionParity) so install.sh / install.ps1 / Formula /
# build-release.sh / Go fallback can NEVER drift apart again.
#
# Usage:
#   bash scripts/release.sh <version> [--out-dir DIR] [--sync-tap]
# Environment:
#   TOKENBAR_TAP_REPO  Homebrew tap repo (default: tokenbar-me/homebrew-tap)
# Example:
#   bash scripts/release.sh 0.8.7
#   bash scripts/release.sh 0.8.7 --sync-tap
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <semver-without-v> [--out-dir DIR] [--sync-tap]" >&2
  exit 2
fi

case "$1" in
  -h|--help)
    echo "Usage: $0 <semver-without-v> [--out-dir DIR] [--sync-tap]"
    exit 0
    ;;
esac

VERSION="${1#v}"
shift
OUT_DIR=""
SYNC_TAP=0
TAP_REPO="${TOKENBAR_TAP_REPO:-tokenbar-me/homebrew-tap}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --out-dir)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --out-dir requires a non-empty value" >&2
        exit 2
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      if [ -z "$OUT_DIR" ]; then
        echo "error: --out-dir requires a non-empty value" >&2
        exit 2
      fi
      shift
      ;;
    --sync-tap)
      SYNC_TAP=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 <semver-without-v> [--out-dir DIR] [--sync-tap]"
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$'; then
  echo "error: invalid semver '$VERSION'" >&2
  exit 2
fi

if ! printf '%s\n' "$TAP_REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
  echo "error: invalid TOKENBAR_TAP_REPO '$TAP_REPO' (expected OWNER/REPO)" >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
OUT_DIR="${OUT_DIR:-${ROOT_DIR}/dist/v${VERSION}}"

echo "[release] 1/5 Syncing version=${VERSION} across scripts/install.sh, scripts/install.ps1, scripts/build-release.sh, and internal/client/http.go..."
python3 - "$ROOT_DIR" "$VERSION" <<'PY'
import pathlib, re, sys
root, ver = pathlib.Path(sys.argv[1]), sys.argv[2]

def sub_exact(text: str, pattern: str, repl: str, label: str) -> str:
    updated, count = re.subn(pattern, repl, text, count=1)
    if count != 1:
        raise SystemExit(f"release.sh: expected 1 match for {label}, got {count}")
    return updated

install = root / "scripts" / "install.sh"
text = install.read_text()
text = sub_exact(
    text,
    r'(?m)^(#\s+TOKENBAR_VERSION\s+Release version \(e\.g\. )[^;]+(; default: )[^)]+(\))$',
    rf'\g<1>{ver}\g<2>{ver}\g<3>',
    "scripts/install.sh header doc",
)
text = sub_exact(
    text,
    r'(?m)^(VERSION="\$\{TOKENBAR_VERSION:-)[^}]+(\}")$',
    rf'\g<1>{ver}\g<2>',
    "scripts/install.sh default VERSION",
)
install.write_text(text)

install_ps1 = root / "scripts" / "install.ps1"
ptext = install_ps1.read_text()
ptext = sub_exact(
    ptext,
    r'(?m)^(#\s+-Version / TOKENBAR_VERSION\s+Release version \(e\.g\. )[^;]+(; default: )[^)]+(\))$',
    rf'\g<1>{ver}\g<2>{ver}\g<3>',
    "scripts/install.ps1 header doc",
)
ptext = sub_exact(
    ptext,
    r'(?m)^(\s*\[string\]\$Version\s*=\s*")[^"]+("(?:,)?)$',
    rf'\g<1>{ver}\g<2>',
    "scripts/install.ps1 default Version",
)
install_ps1.write_text(ptext)

build = root / "scripts" / "build-release.sh"
btext = build.read_text()
btext = sub_exact(
    btext,
    r'(?m)^([ \t]*VERSION=")[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?(")$',
    rf'\g<1>{ver}\g<2>',
    "scripts/build-release.sh fallback VERSION",
)
build.write_text(btext)

go_http = root / "internal" / "client" / "http.go"
gtext = go_http.read_text()
gtext = sub_exact(
    gtext,
    r'(?m)^(\s*Version\s*=\s*")[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?(")$',
    rf'\g<1>{ver}\g<2>',
    "internal/client/http.go Version",
)
go_http.write_text(gtext)
PY

echo "[release] 2/5 Building deterministic 6-platform archives (darwin/linux .tar.gz + windows .zip) + SHA256SUMS into ${OUT_DIR}..."
rm -rf "$OUT_DIR" && mkdir -p "$OUT_DIR"
VERSION="$VERSION" OUT_DIR="$OUT_DIR" bash scripts/build-release.sh

echo "[release] 3/5 Verifying all 6 SHA256SUMS entries and updating Formula/tokenbar.rb..."
python3 - "$ROOT_DIR" "$VERSION" "$OUT_DIR/SHA256SUMS" <<'PY'
import pathlib, re, sys
root, ver, sums_path = pathlib.Path(sys.argv[1]), sys.argv[2], pathlib.Path(sys.argv[3])
hashes = {}
for line in sums_path.read_text().splitlines():
    parts = line.split()
    if len(parts) == 2:
        hashes[parts[1]] = parts[0]

def need(filename):
    if filename not in hashes:
        raise SystemExit(f"missing checksum for {filename}")
    return hashes[filename]

for win_arch in ("amd64", "arm64"):
    need(f"tokenbar_{ver}_windows_{win_arch}.zip")

formula = root / "Formula" / "tokenbar.rb"
ftext = formula.read_text()
ftext = re.sub(r'(?m)^(\s*version\s+")[^"]+(")$', rf'\g<1>{ver}\g<2>', ftext, count=1)
for plat in ("darwin_arm64", "darwin_amd64", "linux_arm64", "linux_amd64"):
    h = need(f"tokenbar_{ver}_{plat}.tar.gz")
    ftext = re.sub(
        rf'(tokenbar_#{{version}}_{plat}\.tar\.gz"\n\s*sha256\s+")[0-9a-f]{{64}}(")',
        rf'\g<1>{h}\g<2>',
        ftext,
        count=1,
    )
formula.write_text(ftext)
PY

echo "[release] 4/5 Running full Go race test suite (including TestReleaseVersionParity)..."
go test -race -count=1 ./...

echo "[release] 5/5 Verifying offline install.sh against generated archives..."
TMP_INST="$(mktemp -d)"
trap 'rm -rf "$TMP_INST"' EXIT
TOKENBAR_VERSION="$VERSION" \
  TOKENBAR_BASE_URL="file://${OUT_DIR}" \
  TOKENBAR_INSTALL_ALLOW_FILE=1 \
  TOKENBAR_INSTALL_DIR="$TMP_INST" \
  sh scripts/install.sh
"$TMP_INST/tokenbar" version

echo "[release] READY: v${VERSION} artifacts + synced Formula/install.sh/install.ps1/build-release.sh/internal/client/http.go verified in ${OUT_DIR}"

if [ "$SYNC_TAP" -eq 1 ]; then
  echo "[release] Syncing Formula/tokenbar.rb to Homebrew tap (${TAP_REPO})..."
  bash "${ROOT_DIR}/scripts/sync-homebrew-tap.sh" \
    --formula "${ROOT_DIR}/Formula/tokenbar.rb" \
    --tap-repo "${TAP_REPO}"
else
  cat <<EOF

[release] Post-release checklist:
  1. Commit & push v${VERSION} release changes and publish GitHub Release v${VERSION} with assets from ${OUT_DIR}/
  2. Sync Homebrew tap (zero-404-window check verifies all 4 tarballs return HTTP 200 before pushing):
       bash scripts/sync-homebrew-tap.sh --formula Formula/tokenbar.rb --tap-repo ${TAP_REPO}
EOF
fi
