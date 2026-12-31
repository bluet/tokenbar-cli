#!/usr/bin/env bash
# scripts/sync-homebrew-tap.sh — Zero-404-window Homebrew tap sync for Tokenbar CLI.
#
# Validates Formula/tokenbar.rb syntax (ruby -c when available), extracts `version`
# and all 4 platform release URLs (darwin/linux x arm64/amd64), verifies every URL
# returns HTTP 200 (unless --skip-url-check is explicitly passed for local dry-run
# testing), clones the tap repo into a temporary directory, updates Formula/tokenbar.rb,
# and commits + pushes to `main` (or prints the diff without pushing under --dry-run).
#
# Usage:
#   bash scripts/sync-homebrew-tap.sh [options]
#
# Options:
#   --formula PATH        Path to Formula/tokenbar.rb (default: Formula/tokenbar.rb)
#   --tap-repo OWNER/REPO GitHub tap repository (default: $TOKENBAR_TAP_REPO or tokenbar-me/homebrew-tap)
#   --dry-run             Validate, clone, and print diff without committing or pushing
#   --skip-url-check      Skip live HTTP 200 verification (for local dry-run tests only)
#   -h, --help            Show this help message
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: sync-homebrew-tap.sh [--formula PATH] [--tap-repo OWNER/REPO] [--dry-run] [--skip-url-check]

Options:
  --formula PATH        Path to Formula/tokenbar.rb (default: Formula/tokenbar.rb)
  --tap-repo OWNER/REPO GitHub tap repository (default: tokenbar-me/homebrew-tap, or $TOKENBAR_TAP_REPO)
  --dry-run             Validate, clone, and show diff without committing or pushing
  --skip-url-check      Skip live HTTP 200 checks on the 4 release URLs (local dry-run only)
  -h, --help            Print this usage message
EOF
}

FORMULA_PATH="Formula/tokenbar.rb"
TAP_REPO="${TOKENBAR_TAP_REPO:-tokenbar-me/homebrew-tap}"
DRY_RUN=0
SKIP_URL_CHECK=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --formula)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --formula requires a non-empty path" >&2
        exit 2
      fi
      FORMULA_PATH="$2"
      shift 2
      ;;
    --formula=*)
      FORMULA_PATH="${1#--formula=}"
      if [ -z "$FORMULA_PATH" ]; then
        echo "error: --formula requires a non-empty path" >&2
        exit 2
      fi
      shift
      ;;
    --tap-repo)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --tap-repo requires a non-empty OWNER/REPO value" >&2
        exit 2
      fi
      TAP_REPO="$2"
      shift 2
      ;;
    --tap-repo=*)
      TAP_REPO="${1#--tap-repo=}"
      if [ -z "$TAP_REPO" ]; then
        echo "error: --tap-repo requires a non-empty OWNER/REPO value" >&2
        exit 2
      fi
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-url-check)
      SKIP_URL_CHECK=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! printf '%s\n' "$TAP_REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
  echo "error: invalid --tap-repo '${TAP_REPO}' (expected OWNER/REPO)" >&2
  exit 2
fi

if [ "$SKIP_URL_CHECK" -eq 1 ] && [ "$DRY_RUN" -ne 1 ]; then
  echo "error: --skip-url-check is only permitted together with --dry-run (zero-404-window guarantee)" >&2
  exit 2
fi

if [ ! -f "$FORMULA_PATH" ] || [ ! -r "$FORMULA_PATH" ]; then
  echo "error: formula file not found or unreadable: ${FORMULA_PATH}" >&2
  exit 1
fi

for req in git python3; do
  if ! command -v "$req" >/dev/null 2>&1; then
    echo "error: required tool not found in PATH: ${req}" >&2
    exit 1
  fi
done

if [ "$SKIP_URL_CHECK" -ne 1 ] && ! command -v curl >/dev/null 2>&1; then
  echo "error: required tool not found in PATH: curl" >&2
  exit 1
fi

FORMULA_ABS="$(python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$FORMULA_PATH")"

echo "[sync-tap] 1/4 Validating Ruby syntax for ${FORMULA_PATH}..."
if command -v ruby >/dev/null 2>&1; then
  ruby -c "$FORMULA_ABS"
else
  echo "[sync-tap] warning: ruby not found in PATH; skipping ruby -c syntax check" >&2
fi

echo "[sync-tap] 2/4 Parsing version, checksums, and 4 platform URLs from ${FORMULA_PATH}..."
PARSED="$(python3 - "$FORMULA_ABS" <<'PY'
import pathlib, re, sys

text = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")

versions = re.findall(r'(?m)^\s*version\s+"([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)"\s*$', text)
if len(versions) != 1:
    raise SystemExit(f"error: expected exactly 1 semver version line in Formula, found {len(versions)}")
version = versions[0]

raw_urls = re.findall(r'(?m)^\s*url\s+"([^"]+)"\s*$', text)
if len(raw_urls) != 4:
    raise SystemExit(f"error: expected exactly 4 platform url lines in Formula, found {len(raw_urls)}")

sha_values = re.findall(r'(?m)^\s*sha256\s+"([0-9a-f]{64})"\s*$', text)
if len(sha_values) != 4:
    raise SystemExit(f"error: expected exactly 4 valid 64-hex sha256 lines in Formula, found {len(sha_values)}")

resolved_urls = []
for u in raw_urls:
    resolved = u.replace("#{version}", version)
    if not resolved.startswith("https://"):
        raise SystemExit(f"error: non-HTTPS release URL in Formula: {resolved}")
    if "#{" in resolved:
        raise SystemExit(f"error: unresolved Ruby interpolation in Formula URL: {resolved}")
    resolved_urls.append(resolved)

if len(set(resolved_urls)) != 4:
    raise SystemExit("error: duplicate platform URLs detected in Formula")

expected_plats = ("darwin_arm64", "darwin_amd64", "linux_arm64", "linux_amd64")
for plat in expected_plats:
    if not any(f"_{plat}." in u for u in resolved_urls):
        raise SystemExit(f"error: missing expected platform URL for {plat} in Formula")

print(f"VERSION={version}")
for u, s in zip(resolved_urls, sha_values):
    print(f"ENTRY={u}|{s}")
PY
)"

VERSION=""
URL_COUNT=0
FAILURES=0

echo "[sync-tap] 3/4 Verifying release tarball URLs and SHA-256 digests (zero-404-window + integrity check)..."
while IFS= read -r line; do
  case "$line" in
    VERSION=*)
      VERSION="${line#VERSION=}"
      ;;
    ENTRY=*)
      entry="${line#ENTRY=}"
      url="${entry%%|*}"
      expected_sha="${entry##*|}"
      URL_COUNT=$((URL_COUNT + 1))
      if [ "$SKIP_URL_CHECK" -eq 1 ]; then
        echo "[sync-tap] SKIP URL/SHA check (${URL_COUNT}/4): ${url}"
      else
        actual_sha="$(curl -fsSL --connect-timeout 15 --max-time 60 "$url" | python3 -c 'import hashlib, sys; h=hashlib.sha256(); [h.update(c) for c in iter(lambda: sys.stdin.buffer.read(65536), b"")]; print(h.hexdigest())' 2>/dev/null || true)"
        if [ -n "$actual_sha" ] && [ "$actual_sha" = "$expected_sha" ]; then
          echo "[sync-tap] OK (HTTP 200 + SHA-256 match, ${URL_COUNT}/4): ${url}"
        elif [ -z "$actual_sha" ]; then
          echo "error: failed to download published release tarball (non-200 or network error): ${url}" >&2
          FAILURES=$((FAILURES + 1))
        else
          echo "error: SHA-256 mismatch for ${url}: formula=${expected_sha} published=${actual_sha}" >&2
          FAILURES=$((FAILURES + 1))
        fi
      fi
      ;;
  esac
done <<EOF
$PARSED
EOF

if [ -z "$VERSION" ] || [ "$URL_COUNT" -ne 4 ]; then
  echo "error: internal parse error (version='${VERSION}', urls=${URL_COUNT})" >&2
  exit 1
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "error: aborting tap sync — ${FAILURES}/4 release URLs did not return HTTP 200 (zero-404-window guarantee)" >&2
  exit 1
fi

if [ "$SKIP_URL_CHECK" -ne 1 ]; then
  echo "[sync-tap] Verified 4/4 release URLs for v${VERSION} returned HTTP 200."
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
CLONE_DIR="${TMP_DIR}/tap"

echo "[sync-tap] 4/4 Cloning ${TAP_REPO} (branch main) into temporary directory..."
CLONED=0
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  if gh repo clone "$TAP_REPO" "$CLONE_DIR" -- --depth 1 --branch main >/dev/null 2>&1; then
    CLONED=1
  else
    rm -rf "$CLONE_DIR"
  fi
fi

if [ "$CLONED" -ne 1 ]; then
  git clone --depth 1 --branch main "https://github.com/${TAP_REPO}.git" "$CLONE_DIR"
fi

mkdir -p "${CLONE_DIR}/Formula"
cp "$FORMULA_ABS" "${CLONE_DIR}/Formula/tokenbar.rb"

STATUS_OUT="$(git -C "$CLONE_DIR" status --porcelain -- Formula/tokenbar.rb)"
if [ -z "$STATUS_OUT" ]; then
  echo "[sync-tap] ${TAP_REPO} Formula/tokenbar.rb is already up to date at v${VERSION}; no changes to push."
  exit 0
fi

echo "[sync-tap] Formula diff against ${TAP_REPO} (main):"
if git -C "$CLONE_DIR" ls-files --error-unmatch Formula/tokenbar.rb >/dev/null 2>&1; then
  git -C "$CLONE_DIR" diff -- Formula/tokenbar.rb
else
  git -C "$CLONE_DIR" diff --no-index -- /dev/null Formula/tokenbar.rb || true
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[sync-tap] DRY RUN: validated v${VERSION} and diffed against ${TAP_REPO}; skipping commit and push."
  exit 0
fi

git -C "$CLONE_DIR" add -- Formula/tokenbar.rb
GIT_AUTHOR_NAME="Matthew Lien" \
GIT_AUTHOR_EMAIL="bluet@bluet.org" \
GIT_COMMITTER_NAME="Matthew Lien" \
GIT_COMMITTER_EMAIL="bluet@bluet.org" \
git -C "$CLONE_DIR" commit -m "chore(formula): update tokenbar to v${VERSION}"

git -C "$CLONE_DIR" push origin HEAD:main
echo "[sync-tap] SUCCESS: pushed Formula/tokenbar.rb (v${VERSION}) to ${TAP_REPO} (main)."
