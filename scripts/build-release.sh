#!/usr/bin/env bash
# Cross-platform deterministic release build script for Tokenbar CLI (`tokenbar`).
# Produces static CGO_ENABLED=0 archives for darwin/linux x arm64/amd64 + SHA256SUMS.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

VERSION="${VERSION:-${1:-}}"
if [ -z "${VERSION}" ]; then
  if TAG="$(git describe --tags --exact-match 2>/dev/null || true)" && [ -n "${TAG}" ]; then
    VERSION="${TAG#v}"
  else
    VERSION="0.6.0-cli.1"
  fi
fi
VERSION="${VERSION#v}"

COMMIT="${COMMIT:-$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)}"
if [ -n "${BUILD_DATE:-}" ]; then
  BUILD_DATE="${BUILD_DATE}"
elif [ -n "${SOURCE_DATE_EPOCH:-}" ]; then
  BUILD_DATE="$(date -u -r "${SOURCE_DATE_EPOCH}" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -d "@${SOURCE_DATE_EPOCH}" +"%Y-%m-%dT%H:%M:%SZ")"
else
  BUILD_DATE="$(git show -s --format=%cI HEAD 2>/dev/null | sed 's/+00:00$/Z/' || date -u +"%Y-%m-%dT%H:%M:%SZ")"
fi

# Validate ldflags metadata strictly before interpolating into -ldflags.
if [[ "${VERSION}" == "." || "${VERSION}" == ".." || ! "${VERSION}" =~ ^[0-9A-Za-z._+-]+$ ]]; then
  echo "error: invalid VERSION '${VERSION}'" >&2
  exit 1
fi
if [[ ! "${COMMIT}" =~ ^[0-9A-Za-z._-]+$ ]]; then
  echo "error: invalid COMMIT '${COMMIT}'" >&2
  exit 1
fi
if [[ ! "${BUILD_DATE}" =~ ^[0-9A-Za-z:._+-]+$ ]]; then
  echo "error: invalid BUILD_DATE '${BUILD_DATE}'" >&2
  exit 1
fi

if [ -n "${SOURCE_DATE_EPOCH:-}" ]; then
  ARCHIVE_EPOCH="${SOURCE_DATE_EPOCH}"
else
  ARCHIVE_EPOCH="$(git show -s --format=%ct HEAD 2>/dev/null || date -u +%s)"
fi
if [[ ! "${ARCHIVE_EPOCH}" =~ ^[0-9]+$ ]]; then
  echo "error: invalid ARCHIVE_EPOCH '${ARCHIVE_EPOCH}'" >&2
  exit 1
fi

OUT_DIR="${OUT_DIR:-${ROOT_DIR}/dist}"
mkdir -p "${OUT_DIR}"

TARGETS=(
  "darwin arm64"
  "darwin amd64"
  "linux arm64"
  "linux amd64"
)

LDFLAGS="-s -w -X main.binaryVersion=${VERSION} -X main.buildCommit=${COMMIT} -X main.buildDate=${BUILD_DATE}"
STAGING_ROOT="$(mktemp -d)"
cleanup() {
  rm -rf "${STAGING_ROOT}"
}
trap cleanup EXIT INT TERM

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

create_deterministic_targz() {
  local stage_dir="$1"
  local out_archive="$2"
  local epoch="$3"

  if tar --version 2>/dev/null | grep -qi 'GNU tar'; then
    tar -C "${stage_dir}" \
      --sort=name \
      --mtime="@${epoch}" \
      --owner=0 \
      --group=0 \
      --numeric-owner \
      -cf - README.md tokenbar | gzip -n -9 > "${out_archive}"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "${stage_dir}" "${out_archive}" "${epoch}" <<'PY'
import gzip
import os
import sys
import tarfile

stage_dir, out_archive, epoch = sys.argv[1], sys.argv[2], int(sys.argv[3])
members = [("README.md", 0o644), ("tokenbar", 0o755)]

with open(out_archive, "wb") as raw_f:
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw_f, compresslevel=9, mtime=0) as gz_f:
        with tarfile.open(fileobj=gz_f, mode="w", format=tarfile.USTAR_FORMAT) as tf:
            for name, mode in sorted(members, key=lambda item: item[0]):
                full = os.path.join(stage_dir, name)
                info = tf.gettarinfo(full, arcname=name)
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                info.mtime = epoch
                info.mode = mode
                with open(full, "rb") as src:
                    tf.addfile(info, src)
PY
  else
    COPYFILE_DISABLE=1 tar -C "${stage_dir}" --uid 0 --gid 0 --uname "" --gname "" -cf - README.md tokenbar | gzip -n -9 > "${out_archive}"
  fi
}

echo "Building tokenbar v${VERSION} (commit=${COMMIT}, date=${BUILD_DATE}) into ${OUT_DIR}"

ARCHIVES=()
for target in "${TARGETS[@]}"; do
  read -r GOOS GOARCH <<<"${target}"
  ARCHIVE="tokenbar_${VERSION}_${GOOS}_${GOARCH}.tar.gz"
  STAGE_DIR="${STAGING_ROOT}/${GOOS}_${GOARCH}"
  mkdir -p "${STAGE_DIR}"

  echo "  -> ${GOOS}/${GOARCH} (CGO_ENABLED=0)"
  CGO_ENABLED=0 GOOS="${GOOS}" GOARCH="${GOARCH}" \
    go build -trimpath -buildvcs=false -ldflags="${LDFLAGS}" \
    -o "${STAGE_DIR}/tokenbar" ./cmd/tokenbar

  chmod 0755 "${STAGE_DIR}/tokenbar"
  cp "${ROOT_DIR}/README.md" "${STAGE_DIR}/README.md"
  chmod 0644 "${STAGE_DIR}/README.md"

  create_deterministic_targz "${STAGE_DIR}" "${OUT_DIR}/${ARCHIVE}" "${ARCHIVE_EPOCH}"
  ARCHIVES+=("${ARCHIVE}")
done

(
  cd "${OUT_DIR}"
  : > SHA256SUMS
  while IFS= read -r archive; do
    [ -n "${archive}" ] || continue
    sha256_file "${archive}" >> SHA256SUMS
  done < <(printf '%s\n' "${ARCHIVES[@]}" | LC_ALL=C sort)
)

echo "Done. Generated archives and ${OUT_DIR}/SHA256SUMS:"
cat "${OUT_DIR}/SHA256SUMS"
