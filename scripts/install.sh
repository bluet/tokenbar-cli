#!/bin/sh
# One-line installer for Tokenbar CLI (`tokenbar`).
# Usage:
#   curl -fsSL https://tokenbar.me/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/bluet/tokenbar-cli/main/scripts/install.sh | sh
#
# Environment overrides:
#   TOKENBAR_VERSION             Release version (e.g. 0.8.6; default: 0.8.6)
#   TOKENBAR_REPO                GitHub owner/repo (default: bluet/tokenbar-cli)
#   TOKENBAR_INSTALL_DIR         Destination directory (default: $HOME/.local/bin)
#   TOKENBAR_BASE_URL            Custom release download base URL (HTTPS only unless TOKENBAR_INSTALL_ALLOW_FILE=1)
#   TOKENBAR_INSTALL_ALLOW_FILE  Set to 1 to allow file:// TOKENBAR_BASE_URL for local offline verification
#   TOKENBAR_ALIASES             Space-separated short aliases to best-effort link (default: "tbr tkb tb")
#   TOKENBAR_NO_ALIAS            Set to 1 to disable creating short aliases
set -eu

REPO="${TOKENBAR_REPO:-bluet/tokenbar-cli}"
VERSION="${TOKENBAR_VERSION:-0.8.6}"
VERSION="${VERSION#v}"
INSTALL_DIR="${TOKENBAR_INSTALL_DIR:-${HOME}/.local/bin}"
ALLOW_FILE="${TOKENBAR_INSTALL_ALLOW_FILE:-0}"
ALIASES="${TOKENBAR_ALIASES:-tbr tkb tb}"
NO_ALIAS="${TOKENBAR_NO_ALIAS:-0}"

# Validate REPO and VERSION strictly before constructing URLs or filenames.
if ! printf '%s\n' "${REPO}" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
  echo "error: invalid TOKENBAR_REPO '${REPO}'" >&2
  exit 1
fi
if [ "${VERSION}" = "." ] || [ "${VERSION}" = ".." ] || ! printf '%s\n' "${VERSION}" | grep -Eq '^[0-9A-Za-z._+-]+$'; then
  echo "error: invalid TOKENBAR_VERSION '${VERSION}'" >&2
  exit 1
fi

detect_os() {
  case "$(uname -s)" in
    Darwin) echo "darwin" ;;
    Linux)  echo "linux" ;;
    *)
      echo "error: unsupported OS '$(uname -s)' (supported: darwin, linux)" >&2
      exit 1
      ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    arm64|aarch64) echo "arm64" ;;
    x86_64|amd64)  echo "amd64" ;;
    *)
      echo "error: unsupported architecture '$(uname -m)' (supported: arm64, amd64)" >&2
      exit 1
      ;;
  esac
}

download() {
  url="$1"
  dest="$2"
  case "${url}" in
    https://*)
      if command -v curl >/dev/null 2>&1; then
        curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o "${dest}" "${url}"
      elif command -v wget >/dev/null 2>&1; then
        wget -q --https-only --secure-protocol=TLSv1_2 -O "${dest}" "${url}"
      else
        echo "error: neither curl nor wget is available" >&2
        exit 1
      fi
      ;;
    file://*)
      if [ "${ALLOW_FILE}" != "1" ]; then
        echo "error: file:// URLs are forbidden unless TOKENBAR_INSTALL_ALLOW_FILE=1 is set" >&2
        exit 1
      fi
      if command -v curl >/dev/null 2>&1; then
        curl -fsSL --proto '=file' --proto-redir '=file' -o "${dest}" "${url}"
      else
        src_path="${url#file://}"
        if [ ! -f "${src_path}" ]; then
          echo "error: local file not found: ${src_path}" >&2
          exit 1
        fi
        cp "${src_path}" "${dest}"
      fi
      ;;
    *)
      echo "error: refused insecure download URL '${url}' (only https:// is permitted)" >&2
      exit 1
      ;;
  esac
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}' | tr 'A-F' 'a-f'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}' | tr 'A-F' 'a-f'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "${file}" | awk '{print $NF}' | tr 'A-F' 'a-f'
  else
    echo "error: no SHA-256 verifier found (need sha256sum, shasum, or openssl)" >&2
    exit 1
  fi
}

OS="$(detect_os)"
ARCH="$(detect_arch)"
ARCHIVE="tokenbar_${VERSION}_${OS}_${ARCH}.tar.gz"

if [ -n "${TOKENBAR_BASE_URL:-}" ]; then
  BASE_URL="${TOKENBAR_BASE_URL%/}"
else
  BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT INT TERM

echo "Installing tokenbar v${VERSION} (${OS}/${ARCH})..."
download "${BASE_URL}/${ARCHIVE}" "${TMP_DIR}/${ARCHIVE}"
download "${BASE_URL}/SHA256SUMS" "${TMP_DIR}/SHA256SUMS"

EXPECTED_SHA="$(awk -v target="${ARCHIVE}" '$2 == target || $2 == ("*" target) { print $1; exit }' "${TMP_DIR}/SHA256SUMS")"
if [ -z "${EXPECTED_SHA}" ]; then
  echo "error: SHA256SUMS does not contain an entry for ${ARCHIVE}" >&2
  exit 1
fi
if ! printf '%s\n' "${EXPECTED_SHA}" | grep -Eq '^[0-9A-Fa-f]{64}$'; then
  echo "error: invalid SHA-256 format in SHA256SUMS for ${ARCHIVE}" >&2
  exit 1
fi
EXPECTED_SHA="$(printf '%s\n' "${EXPECTED_SHA}" | tr 'A-F' 'a-f')"

ACTUAL_SHA="$(compute_sha256 "${TMP_DIR}/${ARCHIVE}")"
if [ "${ACTUAL_SHA}" != "${EXPECTED_SHA}" ]; then
  echo "error: SHA-256 checksum mismatch for ${ARCHIVE}" >&2
  echo "  expected: ${EXPECTED_SHA}" >&2
  echo "  actual:   ${ACTUAL_SHA}" >&2
  exit 1
fi
echo "Verified SHA-256 (${ACTUAL_SHA})"

# Inspect archive members before extraction: forbid absolute paths, '..' traversal, and symlinks/hardlinks.
TAR_LIST="$(tar -tzf "${TMP_DIR}/${ARCHIVE}")"
if [ -z "${TAR_LIST}" ]; then
  echo "error: archive ${ARCHIVE} is empty" >&2
  exit 1
fi
FOUND_MEMBER=""
while IFS= read -r member; do
  case "${member}" in
    /*)
      echo "error: refused archive member with absolute path: ${member}" >&2
      exit 1
      ;;
    ..|../*|*/..|*/../*)
      echo "error: refused archive member with parent traversal: ${member}" >&2
      exit 1
      ;;
    tokenbar|./tokenbar)
      FOUND_MEMBER="${member}"
      ;;
  esac
done <<EOF
${TAR_LIST}
EOF

if tar -tvzf "${TMP_DIR}/${ARCHIVE}" | grep -Eq '^[lh]'; then
  echo "error: refused archive containing symlink or hardlink entries" >&2
  exit 1
fi

if [ -z "${FOUND_MEMBER}" ]; then
  echo "error: archive ${ARCHIVE} did not contain 'tokenbar' binary" >&2
  exit 1
fi

tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "${TMP_DIR}" "${FOUND_MEMBER}"
EXTRACTED="${TMP_DIR}/tokenbar"
if [ ! -f "${EXTRACTED}" ] || [ -L "${EXTRACTED}" ]; then
  echo "error: extracted 'tokenbar' is missing or is a symlink" >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}"
chmod 0755 "${EXTRACTED}"
mv -f "${EXTRACTED}" "${INSTALL_DIR}/tokenbar"

RESOLVED_INSTALL_DIR="$(cd "${INSTALL_DIR}" && pwd -P)"

is_own_alias_symlink() {
  ap="$1"
  [ -L "${ap}" ] || return 1
  lt="$(readlink "${ap}" 2>/dev/null || true)"
  case "${lt}" in
    tokenbar|./tokenbar|"${INSTALL_DIR}/tokenbar"|"${RESOLVED_INSTALL_DIR}/tokenbar")
      return 0
      ;;
  esac
  if [ -e "${ap}" ] && [ -n "${lt}" ]; then
    target_dir="$(cd "$(dirname -- "${ap}")" && cd "$(dirname -- "${lt}")" 2>/dev/null && pwd -P || true)"
    target_base="$(basename -- "${lt}")"
    if [ -n "${target_dir}" ] && [ "${target_dir}/${target_base}" = "${RESOLVED_INSTALL_DIR}/tokenbar" ]; then
      return 0
    fi
  fi
  return 1
}

append_alias_note() {
  note="$1"
  if [ -z "${ALIAS_SUMMARY}" ]; then
    ALIAS_SUMMARY="${note}"
  else
    ALIAS_SUMMARY="${ALIAS_SUMMARY}, ${note}"
  fi
}

ALIAS_SUMMARY=""
if [ "${NO_ALIAS}" = "1" ]; then
  ALIAS_SUMMARY="disabled (TOKENBAR_NO_ALIAS=1)"
else
  SEEN_ALIASES=" "
  set -f
  for name in ${ALIASES}; do
    case "${SEEN_ALIASES}" in
      *" ${name} "*) continue ;;
    esac
    SEEN_ALIASES="${SEEN_ALIASES}${name} "

    if [ "${name}" = "tokenbar" ]; then
      continue
    fi
    if ! printf '%s\n' "${name}" | grep -Eq '^[a-z0-9][a-z0-9_-]*$'; then
      append_alias_note "skipped ${name} (invalid alias name)"
      continue
    fi

    alias_path="${INSTALL_DIR}/${name}"
    if [ -e "${alias_path}" ] || [ -L "${alias_path}" ]; then
      if is_own_alias_symlink "${alias_path}"; then
        current_target="$(readlink "${alias_path}" 2>/dev/null || true)"
        if [ "${current_target}" != "tokenbar" ]; then
          ln -sf -- tokenbar "${alias_path}"
        fi
        append_alias_note "linked ${name} -> tokenbar"
      else
        append_alias_note "skipped ${name} (existing file at ${alias_path})"
      fi
    else
      existing_cmd="$(command -v "${name}" 2>/dev/null || true)"
      if [ -n "${existing_cmd}" ]; then
        append_alias_note "skipped ${name} (already provided by ${existing_cmd})"
      else
        ln -s -- tokenbar "${alias_path}"
        append_alias_note "linked ${name} -> tokenbar"
      fi
    fi
  done
  set +f
fi

echo "Installed: $("${INSTALL_DIR}/tokenbar" version)"
if [ -n "${ALIAS_SUMMARY}" ]; then
  echo "Aliases: ${ALIAS_SUMMARY}"
fi
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Note: add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
