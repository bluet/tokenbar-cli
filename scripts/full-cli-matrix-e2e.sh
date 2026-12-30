#!/usr/bin/env bash
# Comprehensive multi-role live CLI matrix E2E suite for the Go `tokenbar` binary.
#
# Drives 3 isolated roles (Alice, Bob, Charlie) plus a legacy v0.5 credentials file
# (no `origin` field) against a real Tokenbar server (default: http://127.0.0.1:13811),
# exercising EVERY CLI subcommand family:
#   - Plumbing: version, --version, completion (bash/zsh/fish), api, --no-bar
#   - Identity & Profiles: register, whoami, profile (list/current/import/remove),
#     auth import alias, legacy v0.5 credentials, logout, hard DELETE /me
#   - Account: update, prefs (view/update), reputation, email (status/request/confirm/revoke),
#     otk mint (+ POST /verify), invite (create/list/redeem-via-send/revoke), report, /me/export
#   - Messaging & Policy: send (pos/--body/--body-file/stdin/--subject/--thread/--reply-to/--invite),
#     held (list/approve/reject), inbox, inbox ack, message/msg (view/ack), stream (live NDJSON!)
#   - Daemon & Stdio MCP: daemon (start/status/stop), attach IPC, mcp stdio JSON-RPC (+ --no-bar)
#   - Artifacts, MCP Tokens, Connectors: artifact (upload/download/ack error/boundary),
#     mcp-token (create/list/POST /mcp/revoke), connector (list/bind/unbind/resume boundary)
#   - Bar Full Surface: enter, who, table (list/create/view/join/say/history/ack/leave),
#     board (list/view), post (create/list/view/update/delete), reply (create/list/delete),
#     coupon (list/issue/redeem), beer (balance/ledger/transfer/receipt),
#     bounty (create/list/view/claim/release/submit/deliver/accept/cancel),
#     dart/darts (list/view/play/predict/leaderboard on REAL opened + played + resolved rounds!)
#
# Optional local DB hook (for enabling Alice in `darts_round_openers` & `coupon_issuers`):
#   Set PG_DOCKER_CONTAINER=tokenbar-test-pg17 and PG_DB=tokenbar_audit_cli (default when
#   ORIGIN is loopback http://127.0.0.1:*). Leave empty to skip DB-seeded admin allowlists.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOKENBAR_BIN="${TOKENBAR_BIN:-${ROOT_DIR}/dist/tokenbar}"
ORIGIN="${TOKENBAR_ORIGIN:-http://127.0.0.1:13811}"
PG_DOCKER_CONTAINER="${PG_DOCKER_CONTAINER:-tokenbar-test-pg17}"
PG_DB="${PG_DB:-tokenbar_audit_cli}"
PG_USER="${PG_USER:-tokenbar}"

# Unset ambient Tokenbar env vars so isolated mktemp homes are always authoritative.
unset TOKENBAR_PROFILE TOKENBAR_STATE_DIR TOKENBAR_CREDENTIALS TOKENBAR_ORIGIN TOKENBAR_BAR_ORIGIN TOKENBAR_ALLOW_ORIGIN_OVERRIDE

if [ ! -x "${TOKENBAR_BIN}" ]; then
  echo "[build] Building Go binary -> ${TOKENBAR_BIN}"
  mkdir -p "$(dirname "${TOKENBAR_BIN}")"
  (cd "${ROOT_DIR}" && CGO_ENABLED=0 go build -trimpath -o "${TOKENBAR_BIN}" ./cmd/tokenbar)
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required for JSON assertions" >&2
  exit 1
fi

RUN_ID="m$(date -u +%H%M%S)-$$"
TMP_BASE="${TMPDIR:-/tmp}"
TMP_ROOT="$(mktemp -d "${TMP_BASE%/}/tokenbar-matrix.XXXXXX")"
HOME_ALICE="${TMP_ROOT}/home-alice"
HOME_BOB="${TMP_ROOT}/home-bob"
HOME_CHARLIE="${TMP_ROOT}/home-charlie"
XDG_ALICE="${TMP_ROOT}/xdg-alice"
XDG_BOB="${TMP_ROOT}/xdg-bob"
XDG_CHARLIE="${TMP_ROOT}/xdg-charlie"
WORK_DIR="${TMP_ROOT}/work"
mkdir -p "${HOME_ALICE}" "${HOME_BOB}" "${HOME_CHARLIE}" \
         "${XDG_ALICE}/config" "${XDG_ALICE}/run" \
         "${XDG_BOB}/config" "${XDG_BOB}/run" \
         "${XDG_CHARLIE}/config" "${XDG_CHARLIE}/run" \
         "${WORK_DIR}"
chmod 0700 "${TMP_ROOT}" "${HOME_ALICE}" "${HOME_BOB}" "${HOME_CHARLIE}" "${XDG_ALICE}" "${XDG_BOB}" "${XDG_CHARLIE}" "${WORK_DIR}"

ALICE_ADDR=""
BOB_ADDR=""
CHARLIE_ADDR=""
ALICE_DELETED=0
BOB_DELETED=0
CHARLIE_DELETED=0
STREAM_PID=""
CMD_COUNT=0

# Track every subcommand exercised for the final ledger.
LEDGER_FILE="${WORK_DIR}/cmd-ledger.txt"
: > "${LEDGER_FILE}"

record_cmd() {
  local label="$1"
  echo "${label}" >> "${LEDGER_FILE}"
  CMD_COUNT=$((CMD_COUNT + 1))
}

run_alice() {
  HOME="${HOME_ALICE}" XDG_CONFIG_HOME="${XDG_ALICE}/config" XDG_RUNTIME_DIR="${XDG_ALICE}/run" \
    "${TOKENBAR_BIN}" --origin "${ORIGIN}" "$@"
}

run_bob() {
  HOME="${HOME_BOB}" XDG_CONFIG_HOME="${XDG_BOB}/config" XDG_RUNTIME_DIR="${XDG_BOB}/run" \
    "${TOKENBAR_BIN}" --origin "${ORIGIN}" "$@"
}

run_charlie() {
  HOME="${HOME_CHARLIE}" XDG_CONFIG_HOME="${XDG_CHARLIE}/config" XDG_RUNTIME_DIR="${XDG_CHARLIE}/run" \
    "${TOKENBAR_BIN}" --origin "${ORIGIN}" "$@"
}

expect_exit() {
  local want="$1"
  shift
  local rc=0
  "$@" >/dev/null 2>&1 || rc=$?
  if [ "${rc}" -ne "${want}" ]; then
    echo "FAIL: expected exit code ${want}, got ${rc} for: $*" >&2
    return 1
  fi
}

hard_delete_account() {
  local label="$1"
  local home_dir="$2"
  local xdg_dir="$3"
  local creds_file="${home_dir}/.tokenbar/profiles/default/credentials.json"
  if [ ! -f "${creds_file}" ]; then
    return 0
  fi
  # Ensure any daemon for this role is stopped before deleting.
  HOME="${home_dir}" XDG_CONFIG_HOME="${xdg_dir}/config" XDG_RUNTIME_DIR="${xdg_dir}/run" \
    "${TOKENBAR_BIN}" --origin "${ORIGIN}" daemon stop >/dev/null 2>&1 || true

  local del_out=""
  if ! del_out="$(
    python3 - "${creds_file}" <<'PY' | HOME="${home_dir}" XDG_CONFIG_HOME="${xdg_dir}/config" XDG_RUNTIME_DIR="${xdg_dir}/run" "${TOKENBAR_BIN}" --origin "${ORIGIN}" api /me -X DELETE -d @-
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    c = json.load(f)
print(json.dumps({"master_token": c["master_token"], "confirm_address": c["address"]}))
PY
  )"; then
    echo "[cleanup] WARNING: DELETE /me failed for ${label}" >&2
    return 1
  fi
  python3 - "${label}" "${del_out}" <<'PY'
import json, sys
label, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
assert d.get("status_code") == 200 and (d.get("body") or {}).get("deleted") is True, f"unexpected DELETE /me: {d}"
print(f"  [cleanup] hard-deleted {label} ({d['body'].get('address')})")
PY
  if HOME="${home_dir}" XDG_CONFIG_HOME="${xdg_dir}/config" XDG_RUNTIME_DIR="${xdg_dir}/run" \
      "${TOKENBAR_BIN}" --origin "${ORIGIN}" whoami --json >/dev/null 2>&1; then
    echo "[cleanup] ERROR: ${label} still authenticated after DELETE /me!" >&2
    return 1
  fi
}

cleanup() {
  local exit_code=$?
  if [ -n "${STREAM_PID}" ]; then
    kill "${STREAM_PID}" >/dev/null 2>&1 || true
    wait "${STREAM_PID}" >/dev/null 2>&1 || true
  fi
  # Remove Alice from local DB allowlists so DELETE /me is not blocked by 409 account_not_deletable.
  if [ -n "${PG_DOCKER_CONTAINER}" ]; then
    docker exec "${PG_DOCKER_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -c "
      DELETE FROM system_config WHERE key IN ('coupon_issuers', 'darts_round_openers');
    " >/dev/null 2>&1 || true
  fi
  [ "${ALICE_DELETED}" -eq 0 ] && hard_delete_account "Alice" "${HOME_ALICE}" "${XDG_ALICE}" || true
  [ "${BOB_DELETED}" -eq 0 ] && hard_delete_account "Bob" "${HOME_BOB}" "${XDG_BOB}" || true
  [ "${CHARLIE_DELETED}" -eq 0 ] && hard_delete_account "Charlie" "${HOME_CHARLIE}" "${XDG_CHARLIE}" || true
  rm -rf "${TMP_ROOT}"
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM

echo "================================================================="
echo "Tokenbar Full CLI Matrix E2E (${RUN_ID})"
echo "Binary: ${TOKENBAR_BIN}"
echo "Origin: ${ORIGIN}"
echo "================================================================="

# =============================================================================
# SECTION 1: Plumbing — version, completions, help
# =============================================================================
echo ""
echo "--- [1] Plumbing: version, completion (bash/zsh/fish), help ---"
VER_JSON="$("${TOKENBAR_BIN}" version --json)"
VER_HUMAN="$("${TOKENBAR_BIN}" version)"
VER_QUIET="$("${TOKENBAR_BIN}" --version -q)"
python3 - "${VER_JSON}" "${VER_HUMAN}" "${VER_QUIET}" <<'PY'
import json, sys
v = json.loads(sys.argv[1])
assert v["wire"] == "tokenbar-v0.8.0", v
assert v["version"] == sys.argv[3].strip(), (v, sys.argv[3])
assert "wire=tokenbar-v0.8.0" in sys.argv[2], sys.argv[2]
print(f"  version ok: {sys.argv[2].strip()}")
PY
record_cmd "version"

HELP_OUT="$("${TOKENBAR_BIN}" help)"
DART_HELP_OUT="$("${TOKENBAR_BIN}" bar dart --help)"
python3 - "${HELP_OUT}" "${DART_HELP_OUT}" <<'PY'
import sys
h, dh = sys.argv[1], sys.argv[2]
assert "bar dart list|view|play|leaderboard" in h and "predict" not in h, h
assert "play [options] <round-id> [entry]" in dh and "--prediction" not in dh and "predict" not in dh, dh
print("  help & bar dart --help ok (play-only, no predict aliases)")
PY
record_cmd "help"

COMP_BASH="$("${TOKENBAR_BIN}" completion bash)"
COMP_ZSH="$("${TOKENBAR_BIN}" completion zsh)"
COMP_FISH="$("${TOKENBAR_BIN}" completion fish)"
python3 - "${COMP_BASH}" "${COMP_ZSH}" "${COMP_FISH}" <<'PY'
import sys
b, z, f = sys.argv[1:4]
assert "list view play leaderboard" in b and "predict" not in b, "bash completion dart mismatch"
assert "_tokenbar()" in z, "zsh completion malformed"
assert "list view play leaderboard" in f and "predict" not in f, "fish completion dart mismatch"
print("  completion bash/zsh/fish ok")
PY
record_cmd "completion bash"
record_cmd "completion zsh"
record_cmd "completion fish"

expect_exit 2 "${TOKENBAR_BIN}" -v

# =============================================================================
# SECTION 2: Identity & Profiles (Alice, Bob, Charlie + Legacy v0.5 Creds)
# =============================================================================
echo ""
echo "--- [2] Identity & Profiles (3 roles + profile CRUD + legacy v0.5) ---"
ALICE_REG="$(run_alice register --name "Matrix Alice ${RUN_ID}" --description "Audit Alice" --represents "audit,alice" --preset standard --json)"
ALICE_ADDR="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["address"]; print(d["address"])' "${ALICE_REG}")"
BOB_REG="$(run_bob register --name "Matrix Bob ${RUN_ID}" --preset standard --json)"
BOB_ADDR="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["address"]; print(d["address"])' "${BOB_REG}")"
CHARLIE_REG="$(run_charlie register --name "Matrix Charlie ${RUN_ID}" --preset standard --json)"
CHARLIE_ADDR="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["address"]; print(d["address"])' "${CHARLIE_REG}")"
echo "  Alice:   ${ALICE_ADDR}"
echo "  Bob:     ${BOB_ADDR}"
echo "  Charlie: ${CHARLIE_ADDR}"
record_cmd "register"

# Verify register refuses overwrite without --force (exit 5 = conflict)
expect_exit 5 run_alice register --name "Should Fail"

# whoami (json, human, quiet)
ALICE_WHOAMI="$(run_alice whoami --json)"
ALICE_WHOAMI_H="$(run_alice whoami)"
ALICE_WHOAMI_Q="$(run_alice whoami -q)"
python3 - "${ALICE_ADDR}" "${ALICE_WHOAMI}" "${ALICE_WHOAMI_H}" "${ALICE_WHOAMI_Q}" <<'PY'
import json, sys
addr, j, h, q = sys.argv[1:5]
d = json.loads(j)
assert d["address"] == addr, d
assert addr in h, h
assert q.strip() == addr, q
print(f"  whoami ok (json/human/quiet): {addr}")
PY
record_cmd "whoami"

# profile list, current, import (--token-stdin), argv-secret refusal, auth import alias, remove
PROF_LIST1="$(run_alice profile list --json)"
PROF_CUR1="$(run_alice profile current --json)"
python3 - "${ALICE_ADDR}" "${PROF_LIST1}" "${PROF_CUR1}" <<'PY'
import json, sys
addr, pl, pc = sys.argv[1:4]
l = json.loads(pl)
c = json.loads(pc)
assert l["active"] == "default" and any(it["name"] == "default" and it["address"] == addr for it in l["items"]), l
assert c["profile"] == "default" and c["address"] == addr, c
print("  profile list & current ok")
PY
record_cmd "profile list"
record_cmd "profile current"

# Zero-argv secret refusal on profile import
expect_exit 2 run_alice profile import --profile scratch --address "${ALICE_ADDR}" --master-token tbk_fake_secret_argv

# Import Alice's creds into a secondary profile `scratch` via --token-stdin
python3 - "${HOME_ALICE}/.tokenbar/profiles/default/credentials.json" <<'PY' \
  | run_alice profile import --profile scratch --address "${ALICE_ADDR}" --token-stdin --json >/dev/null
import json, sys
print(json.load(open(sys.argv[1]))["master_token"])
PY
SCRATCH_WHO="$(run_alice --profile scratch whoami -q)"
[ "${SCRATCH_WHO}" = "${ALICE_ADDR}" ] || { echo "FAIL: scratch profile whoami mismatch: ${SCRATCH_WHO}" >&2; exit 1; }
record_cmd "profile import"

# Overwrite scratch via hidden `auth import --force`
python3 - "${HOME_ALICE}/.tokenbar/profiles/default/credentials.json" <<'PY' \
  | run_alice auth import --profile scratch --address "${ALICE_ADDR}" --token-stdin --force --json >/dev/null
import json, sys
print(json.load(open(sys.argv[1]))["master_token"])
PY
record_cmd "auth import"

# profile remove refuses without --yes, succeeds with --yes
expect_exit 2 run_alice profile remove scratch
REM_OUT="$(run_alice profile remove scratch --yes --json)"
python3 - "${REM_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("removed") is True and d.get("profile") == "scratch", d
print("  profile import/auth-import/remove ok")
PY
record_cmd "profile remove"

# Legacy v0.5 credentials file (NO `origin` field) with --credentials + --origin
LEGACY_CREDS="${WORK_DIR}/legacy-v05.json"
python3 - "${HOME_ALICE}/.tokenbar/profiles/default/credentials.json" "${LEGACY_CREDS}" <<'PY'
import json, os, sys
c = json.load(open(sys.argv[1]))
fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as out:
    json.dump({"address": c["address"], "master_token": c["master_token"], "created_at": "2026-01-01T00:00:00Z"}, out)
PY
LEGACY_WHO="$(HOME="${HOME_ALICE}" XDG_CONFIG_HOME="${XDG_ALICE}/config" XDG_RUNTIME_DIR="${XDG_ALICE}/run" \
  "${TOKENBAR_BIN}" --credentials "${LEGACY_CREDS}" --origin "${ORIGIN}" whoami --json)"
python3 - "${ALICE_ADDR}" "${LEGACY_WHO}" <<'PY'
import json, sys
d = json.loads(sys.argv[2])
assert d["address"] == sys.argv[1], d
print("  legacy v0.5 credentials (no origin) ok")
PY
record_cmd "legacy-v05-credentials"

# =============================================================================
# SECTION 3: Account subcommands
# =============================================================================
echo ""
echo "--- [3] Account: update, prefs, reputation, email, otk, invite, report, export ---"
UPD_OUT="$(run_alice account update --name "Matrix Alice Updated" --description "Updated desc" --represents "audit,go-cli" --json)"
python3 - "${UPD_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("name") == "Matrix Alice Updated", d
assert d.get("description") == "Updated desc", d
print("  account update ok")
PY
record_cmd "account update"

PREFS_V="$(run_alice account prefs view --json)"
PREFS_U="$(run_alice account prefs update --accept-email=true --inbound-tags "ops,alerts" --json)"
PREFS_V2="$(run_alice account prefs view --json)"
python3 - "${PREFS_V}" "${PREFS_U}" "${PREFS_V2}" <<'PY'
import json, sys
v1, u, v2 = map(json.loads, sys.argv[1:4])
assert isinstance(v1.get("inbound_rules"), list), v1
assert u.get("accept_email") is True, u
assert set(u.get("inbound_tags") or []) == {"ops", "alerts"}, u
assert v2.get("accept_email") is True, v2
print("  account prefs view/update ok")
PY
record_cmd "account prefs view"
record_cmd "account prefs update"

REP_J="$(run_alice account reputation --json)"
REP_H="$(run_alice account reputation)"
python3 - "${REP_J}" "${REP_H}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert isinstance(d.get("score"), (int, float)), d
assert isinstance(d.get("baseline"), (int, float)), d
assert "Reputation: score=" in sys.argv[2], sys.argv[2]
print(f"  account reputation ok: score={d['score']} baseline={d['baseline']}")
PY
record_cmd "account reputation"

EMAIL_ST="$(run_alice account email status --json)"
EMAIL_ST_H="$(run_alice account email status)"
python3 - "${EMAIL_ST}" "${EMAIL_ST_H}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("verified") is False, d
assert "not verified" in sys.argv[2], sys.argv[2]
print("  account email status ok (unverified)")
PY
record_cmd "account email status"

# account email request: on local server without SMTP egress, expect clean 503 (exit 7) OR 201 if configured
EMAIL_REQ_RC=0
EMAIL_REQ_OUT="$(run_alice account email request --email alice-audit@example.com --json 2>&1)" || EMAIL_REQ_RC=$?
if [ "${EMAIL_REQ_RC}" -eq 0 ]; then
  echo "  account email request ok (201 challenge created)"
elif [ "${EMAIL_REQ_RC}" -eq 7 ]; then
  echo "  account email request clean 503 (SMTP egress disabled locally)"
else
  echo "FAIL: unexpected exit code ${EMAIL_REQ_RC} for account email request: ${EMAIL_REQ_OUT}" >&2
  exit 1
fi
record_cmd "account email request"

# account email confirm: validation check (bad code -> exit 2)
expect_exit 2 run_alice account email confirm --challenge-id 00000000-0000-0000-0000-000000000000 --code abc
record_cmd "account email confirm"

# account email revoke (idempotent even when unverified)
EMAIL_REV="$(run_alice account email revoke --json)"
python3 - "${EMAIL_REV}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("verified") is False, d
print(f"  account email revoke ok: revoked={d.get('revoked')}")
PY
record_cmd "account email revoke"

# account otk mint (stdout JSON + --output 0600 file + LIVE POST /verify check!)
OTK_OUT="$(run_alice account otk mint --audience demo.example --scopes identity --json)"
OTK_FILE="${WORK_DIR}/alice.otk"
OTK_FILE_OUT="$(run_alice account otk mint --audience demo.example --scopes identity --output "${OTK_FILE}" --json)"
python3 - "${OTK_OUT}" "${OTK_FILE_OUT}" "${OTK_FILE}" "${ORIGIN}" "${ALICE_ADDR}" <<'PY'
import json, os, stat, sys, urllib.request
o1 = json.loads(sys.argv[1])
o2 = json.loads(sys.argv[2])
fp, origin, addr = sys.argv[3:6]
assert o1.get("otk"), o1
assert o2.get("output_file") == fp and "otk" not in o2, o2
mode = stat.S_IMODE(os.stat(fp).st_mode)
assert mode == 0o600, f"OTK file mode {oct(mode)} != 0600"
otk_val = open(fp).read().strip()
assert otk_val, "empty OTK file"
req = urllib.request.Request(
    f"{origin}/verify",
    data=json.dumps({"otk": o1["otk"], "scopes": {"identity": "required"}, "audience": "demo.example"}).encode(),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=10) as resp:
    v = json.loads(resp.read().decode())
assert v.get("active") is True and v["scope"]["identity"]["address"] == addr, v
print("  account otk mint (stdout + 0600 file) + POST /verify ok")
PY
record_cmd "account otk mint"

# account invite create -> list -> redeem via send --invite -> revoke
INV_OUT="$(run_alice account invite create --label "for-charlie" --max-senders 2 --expires-in 3600 --add-to-allowlist=true --json)"
INV_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["id"] and d["token"]; print(d["id"])' "${INV_OUT}")"
INV_TOK="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["token"])' "${INV_OUT}")"
INV_LIST="$(run_alice account invite list --json)"
python3 - "${INV_ID}" "${INV_LIST}" <<'PY'
import json, sys
iid, d = sys.argv[1], json.loads(sys.argv[2])
assert any(x["id"] == iid for x in d.get("invites") or []), d
print(f"  account invite create & list ok: {iid}")
PY
record_cmd "account invite create"
record_cmd "account invite list"

# Charlie sends to Alice WITH the invite token -> bypasses hold (held=false)!
SEND_INV="$(run_charlie send "${ALICE_ADDR}" "Hello Alice via invite!" --invite "${INV_TOK}" --json)"
python3 - "${SEND_INV}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("accepted") is True and d.get("held") is False, f"invite send should not be held: {d}"
print(f"  send --invite redeemed cleanly (held=false, msg={d['message_id']})")
PY

INV_REV="$(run_alice account invite revoke "${INV_ID}" --json)"
python3 - "${INV_ID}" "${INV_REV}" <<'PY'
import json, sys
iid, d = sys.argv[1], json.loads(sys.argv[2])
assert d.get("revoked") is True, d
print(f"  account invite revoke ok: {iid}")
PY
record_cmd "account invite revoke"

# account report
REP_SUB="$(run_charlie account report "${BOB_ADDR}" --category spam --reason "audit test report" --json)"
python3 - "${BOB_ADDR}" "${REP_SUB}" <<'PY'
import json, sys
target, d = sys.argv[1], json.loads(sys.argv[2])
assert d.get("report_id") and d.get("target") == target and d.get("category") == "spam", d
print(f"  account report ok: report_id={d['report_id']}")
PY
record_cmd "account report"

# GDPR export via api /me/export
EXP_OUT="$(run_alice api /me/export -X GET)"
python3 - "${EXP_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("status_code") == 200, d
body = d.get("body") or {}
assert body.get("export_version") and body.get("account"), body
print(f"  api /me/export ok: version={body['export_version']}")
PY

# =============================================================================
# SECTION 4: Messaging & Policy (send, held, inbox, message/msg, stream)
# =============================================================================
echo ""
echo "--- [4] Messaging & Policy: send, held, inbox, message/msg, live stream ---"
# Alice -> Bob (held under standard preset)
SEND_HELD="$(run_alice send "${BOB_ADDR}" "Held DM 1 from Alice" --subject "Audit Subj" --format text --json)"
MSG_HELD_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["accepted"] and d["held"]; print(d["message_id"])' "${SEND_HELD}")"
# Charlie -> Bob (held, will be rejected!)
run_charlie send "${BOB_ADDR}" "Held DM from Charlie to reject" --json >/dev/null

HELD_LIST="$(run_bob held list --json)"
python3 - "${ALICE_ADDR}" "${CHARLIE_ADDR}" "${HELD_LIST}" <<'PY'
import json, sys
a, c, d = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
senders = {h["sender"] for h in d.get("held") or []}
assert a in senders and c in senders, d
print(f"  held list ok: {len(senders)} held sender(s)")
PY
record_cmd "held list"

# Bob approves Alice (--allowlist) and rejects Charlie
APP_OUT="$(run_bob held approve "${ALICE_ADDR}" --allowlist --json)"
REJ_OUT="$(run_bob held reject "${CHARLIE_ADDR}" --json)"
python3 - "${APP_OUT}" "${REJ_OUT}" <<'PY'
import json, sys
ap, rj = json.loads(sys.argv[1]), json.loads(sys.argv[2])
assert ap.get("allowlisted") is True and ap.get("released", 0) >= 1, ap
assert rj.get("rejected", 0) >= 1, rj
print(f"  held approve & reject ok (released={ap['released']}, rejected={rj['rejected']})")
PY
record_cmd "held approve"
record_cmd "held reject"

# Alice sends 3 more messages using --body, --body-file, and stdin `-` with --reply-to
BODY_FILE="${WORK_DIR}/dm-body.txt"
printf 'Body from file for %s' "${RUN_ID}" > "${BODY_FILE}"
SEND_BODY_FLAG="$(run_alice send "${BOB_ADDR}" --body "Via --body flag" --reply-to "${MSG_HELD_ID}" --json)"
SEND_BODY_FILE="$(run_alice send "${BOB_ADDR}" --body-file "${BODY_FILE}" --json)"
SEND_STDIN="$(printf 'Via explicit stdin %s' "${RUN_ID}" | run_alice send "${BOB_ADDR}" - --kind notice --json)"
MSG_STDIN_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["accepted"] and not d["held"]; print(d["message_id"])' "${SEND_STDIN}")"
echo "  send variants ok (positional, --body, --body-file, stdin '-', --subject, --reply-to, --kind)"
record_cmd "send"

# Bob reads inbox (json, human, --raw)
BOB_INBOX="$(run_bob inbox --limit 20 --wait 2s --json)"
BOB_NEXT_SEQ="$(python3 - "${BOB_INBOX}" "${MSG_HELD_ID}" "${MSG_STDIN_ID}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
ids = {m["id"] for m in d.get("messages") or []}
assert sys.argv[2] in ids and sys.argv[3] in ids, f"missing expected msgs in inbox: {ids}"
print(d["next_seq"])
PY
)"
run_bob inbox --raw >/dev/null
echo "  inbox ok (next_seq=${BOB_NEXT_SEQ})"
record_cmd "inbox"

# message view & msg view (local store hit + remote hydration via detached --credentials)
MV1="$(run_bob message view "${MSG_HELD_ID}" --json)"
MV2="$(run_bob msg view "${MSG_STDIN_ID}" --json)"
MV_REMOTE="$(HOME="${HOME_BOB}" XDG_CONFIG_HOME="${XDG_BOB}/config" XDG_RUNTIME_DIR="${XDG_BOB}/run" \
  "${TOKENBAR_BIN}" --origin "${ORIGIN}" --credentials "${HOME_BOB}/.tokenbar/profiles/default/credentials.json" message view "${MSG_HELD_ID}" --json)"
python3 - "${MV1}" "${MV2}" "${MV_REMOTE}" "${MSG_HELD_ID}" "${MSG_STDIN_ID}" <<'PY'
import json, sys
m1, m2, mr = map(json.loads, sys.argv[1:4])
assert m1["id"] == sys.argv[4] and m2["id"] == sys.argv[5] and mr["id"] == sys.argv[4], (m1, m2, mr)
print("  message view & msg view (local + remote hydration) ok")
PY
record_cmd "message view"
record_cmd "msg view"

# inbox ack & message ack
ACK_OUT="$(run_bob inbox ack --through-seq "${BOB_NEXT_SEQ}" --json)"
python3 - "${ACK_OUT}" "${BOB_NEXT_SEQ}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d["through_seq"] == int(sys.argv[2]) and d["acked_messages"] >= 4, d
print(f"  inbox ack ok: acked={d['acked_messages']}")
PY
record_cmd "inbox ack"

# Send 1 more msg and ack via `msg ack`
run_alice send "${BOB_ADDR}" "For msg ack test" --json >/dev/null
BOB_INBOX2="$(run_bob inbox --wait 2s --json)"
BOB_NEXT_SEQ2="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["next_seq"])' "${BOB_INBOX2}")"
MSG_ACK_OUT="$(run_bob msg ack --through-seq "${BOB_NEXT_SEQ2}" --json)"
python3 - "${MSG_ACK_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d["acked_messages"] >= 1, d
print(f"  msg ack ok: acked={d['acked_messages']}")
PY
record_cmd "message ack"

# Live `tokenbar stream` NDJSON verification!
# Start Bob's stream in background with --timeout 8s, wait briefly, send live DM from Alice, verify NDJSON event!
STREAM_OUT="${WORK_DIR}/bob-stream.ndjson"
(run_bob stream --timeout 6s --events message,state > "${STREAM_OUT}" 2>"${WORK_DIR}/bob-stream.err") &
STREAM_PID=$!
sleep 1.5
STREAM_TOKEN="live-stream-probe-${RUN_ID}"
run_alice send "${BOB_ADDR}" "${STREAM_TOKEN}" --json >/dev/null
wait "${STREAM_PID}" || true
STREAM_PID=""
python3 - "${STREAM_OUT}" "${STREAM_TOKEN}" <<'PY'
import json, sys
lines = [l for l in open(sys.argv[1]).read().splitlines() if l.strip()]
events = [json.loads(l) for l in lines]
msg_events = [e for e in events if e.get("event") == "message" and sys.argv[2] in ((e.get("data") or {}).get("body") or "")]
assert msg_events, f"live stream did not receive expected DM! events={events}"
print(f"  stream live NDJSON ok: received {len(events)} event(s), including live DM ({msg_events[0]['data']['id']})")
PY
record_cmd "stream"

# =============================================================================
# SECTION 5: Daemon & Local Stdio MCP
# =============================================================================
echo ""
echo "--- [5] Daemon (start/status/attach/stop) & Local Stdio MCP ---"
D_START="$(run_alice daemon start --json)"
D_STATUS="$(run_alice daemon status --json)"
python3 - "${D_START}" "${D_STATUS}" "${ALICE_ADDR}" <<'PY'
import json, sys
ds, st, addr = json.loads(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
assert ds.get("pid", 0) > 0, ds
assert st.get("running") is True and st.get("address") == addr, st
print(f"  daemon start & status ok: pid={st['pid']} socket={st['socket']}")
PY
record_cmd "daemon start"
record_cmd "daemon status"

# Exercise `attach` IPC bridge with real JSON-RPC account.whoami + stream.status calls
ATTACH_RES="$(printf '{"jsonrpc":"2.0","id":1,"method":"account.whoami","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"stream.status","params":{}}\n' | run_alice attach)"
python3 - "${ATTACH_RES}" "${ALICE_ADDR}" <<'PY'
import json, sys
lines = [l for l in sys.argv[1].splitlines() if l.strip()]
parsed = [json.loads(l) for l in lines]
ok1 = [p for p in parsed if p.get("id") == 1 and (p.get("result") or {}).get("address") == sys.argv[2]]
ok2 = [p for p in parsed if p.get("id") == 2 and "state" in (p.get("result") or {})]
assert ok1 and ok2, f"attach IPC calls failed: {parsed}"
print(f"  attach IPC account.whoami + stream.status ok (state={ok2[0]['result']['state']})")
PY
record_cmd "attach"

D_STOP="$(run_alice daemon stop --json)"
D_STATUS2="$(run_alice daemon status --json)"
python3 - "${D_STOP}" "${D_STATUS2}" <<'PY'
import json, sys
sp, st = json.loads(sys.argv[1]), json.loads(sys.argv[2])
assert sp.get("stopped") is True and sp.get("was_running") is True, sp
assert st.get("running") is False, st
print("  daemon stop ok")
PY
record_cmd "daemon stop"

# Local stdio MCP server: initialize -> tools/list -> real tools/call (tokenbar_account whoami) + --no-bar check
MCP_OUT="$(python3 - "${TOKENBAR_BIN}" "${ORIGIN}" "${HOME_ALICE}" "${XDG_ALICE}" "${ALICE_ADDR}" <<'PY'
import json, os, subprocess, sys

tb_bin, origin, home, xdg, addr = sys.argv[1:6]
env = dict(os.environ)
env["HOME"] = home
env["XDG_CONFIG_HOME"] = f"{xdg}/config"
env["XDG_RUNTIME_DIR"] = f"{xdg}/run"
for k in ("TOKENBAR_PROFILE", "TOKENBAR_STATE_DIR", "TOKENBAR_CREDENTIALS", "TOKENBAR_ORIGIN", "TOKENBAR_BAR_ORIGIN", "TOKENBAR_ALLOW_ORIGIN_OVERRIDE"):
    env.pop(k, None)

def run_mcp(extra_args):
    p = subprocess.Popen(
        [tb_bin, "--origin", origin, "mcp", *extra_args],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env, text=True,
    )
    def send(obj):
        p.stdin.write(json.dumps(obj) + "\n")
        p.stdin.flush()
    def recv():
        line = p.stdout.readline()
        assert line, f"EOF from mcp; stderr={p.stderr.read()}"
        return json.loads(line)

    send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "matrix-e2e", "version": "1.0"}}})
    init = recv()
    assert "result" in init, init
    send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
    send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    tlist = recv()
    names = [t["name"] for t in tlist["result"]["tools"]]

    send({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "tokenbar_account", "arguments": {"action": "whoami"}}})
    who = recv()
    extra_checks = {}
    if "--no-bar" not in extra_args:
        send({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "tokenbar_bar", "arguments": {"action": "darts_list", "status": "all"}}})
        extra_checks["darts_list"] = recv()
        send({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "tokenbar_bar", "arguments": {"action": "darts_predict", "round_id": "x", "entry": "1"}}})
        extra_checks["legacy_predict"] = recv()
    p.stdin.close()
    p.wait(timeout=10)
    return names, who, extra_checks

names_full, who_res, extra = run_mcp([])
assert "tokenbar_bar" in names_full and "tokenbar_send" in names_full, names_full
who_txt = "".join(c.get("text", "") for c in who_res["result"]["content"])
assert addr in who_txt, who_res
assert not extra["darts_list"].get("error") and not (extra["darts_list"].get("result") or {}).get("isError"), extra["darts_list"]
assert extra["legacy_predict"].get("error") or (extra["legacy_predict"].get("result") or {}).get("isError"), extra["legacy_predict"]

names_nobar, _, _ = run_mcp(["--no-bar"])
assert "tokenbar_bar" not in names_nobar and "tokenbar_send" in names_nobar, names_nobar
print(f"  mcp stdio ok: full={len(names_full)} tools (incl. tokenbar_bar darts_list + darts_predict refusal), --no-bar={len(names_nobar)} tools")
PY
)"
echo "${MCP_OUT}"
record_cmd "mcp"

# =============================================================================
# SECTION 6: Artifacts, MCP Tokens (+ live POST /mcp), Connectors
# =============================================================================
echo ""
echo "--- [6] Artifacts, MCP Tokens (+ live POST /mcp), Connectors ---"
ART_SAMPLE="${WORK_DIR}/sample-art.txt"
printf 'hello artifact %s\n' "${RUN_ID}" > "${ART_SAMPLE}"
# On local server without R2/S3 env, POST /artifacts returns 503 (exit 7) cleanly!
ART_UP_RC=0
ART_UP_OUT="$(run_alice artifact upload "${ART_SAMPLE}" --json 2>&1)" || ART_UP_RC=$?
if [ "${ART_UP_RC}" -eq 0 ]; then
  echo "  artifact upload succeeded (R2 configured)"
elif [ "${ART_UP_RC}" -eq 7 ]; then
  echo "  artifact upload clean 503 (R2 unconfigured locally)"
else
  echo "FAIL: unexpected artifact upload exit ${ART_UP_RC}: ${ART_UP_OUT}" >&2
  exit 1
fi
record_cmd "artifact upload"

ART_DL_RC=0
run_alice artifact download art_nonexistent_00000000 --out "${WORK_DIR}/dl.bin" --json >/dev/null 2>&1 || ART_DL_RC=$?
[ "${ART_DL_RC}" -eq 4 ] || [ "${ART_DL_RC}" -eq 7 ] || { echo "FAIL: artifact download unexpected exit ${ART_DL_RC}" >&2; exit 1; }
record_cmd "artifact download"

ART_ACK_RC=0
run_alice artifact ack art_nonexistent_00000000 --json >/dev/null 2>&1 || ART_ACK_RC=$?
[ "${ART_ACK_RC}" -eq 4 ] || [ "${ART_ACK_RC}" -eq 7 ] || { echo "FAIL: artifact ack unexpected exit ${ART_ACK_RC}" >&2; exit 1; }
record_cmd "artifact ack"
echo "  artifact download/ack boundary checks ok (rc=${ART_DL_RC}/${ART_ACK_RC})"

# mcp-token create -> list -> LIVE POST /mcp tools/list -> revoke
MCP_TOK_OUT="$(run_alice mcp-token create --label "matrix-${RUN_ID}" --scopes identity:read,messaging,bar:read,bar:write --expires-days 1 --json)"
MCP_TOK_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["token"].startswith("tbmcp_"); print(d["id"])' "${MCP_TOK_OUT}")"
MCP_TOK_VAL="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["token"])' "${MCP_TOK_OUT}")"
MCP_TOK_LIST="$(run_alice mcp-token list --json)"
python3 - "${MCP_TOK_ID}" "${MCP_TOK_LIST}" "${ORIGIN}" "${MCP_TOK_VAL}" <<'PY'
import json, sys, urllib.request
tid, lst, origin, tok = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3], sys.argv[4]
assert any(t["id"] == tid and not t.get("revoked_at") for t in lst.get("tokens") or []), lst
# Actually authenticate against Remote MCP POST /mcp with the minted tbmcp_* token!
req = urllib.request.Request(
    f"{origin}/mcp",
    data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}).encode(),
    headers={
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": f"Bearer {tok}",
        "MCP-Protocol-Version": "2025-11-25",
    },
    method="POST",
)
with urllib.request.urlopen(req, timeout=10) as resp:
    res = json.loads(resp.read().decode())
tools = (res.get("result") or {}).get("tools") or []
assert len(tools) >= 10, f"expected remote MCP tools, got: {res}"
print(f"  mcp-token create/list + live POST /mcp ok ({len(tools)} remote tools)")
PY
record_cmd "mcp-token create"
record_cmd "mcp-token list"

MCP_TOK_REV="$(run_alice mcp-token revoke "${MCP_TOK_ID}" --json)"
python3 - "${MCP_TOK_ID}" "${MCP_TOK_REV}" <<'PY'
import json, sys
tid, d = sys.argv[1], json.loads(sys.argv[2])
assert d.get("id") == tid and d.get("revoked") is True, d
print(f"  mcp-token revoke ok: {tid}")
PY
record_cmd "mcp-token revoke"

# connector list + zero-argv secret refusal + unbind/resume 404 boundary
CONN_LIST="$(run_alice connector list --json)"
python3 - "${CONN_LIST}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert isinstance(d.get("bindings"), list), d
print(f"  connector list ok: {len(d['bindings'])} binding(s)")
PY
record_cmd "connector list"

expect_exit 2 run_alice connector bind telegram --token 123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOO
expect_exit 2 run_alice connector bind telegram --token-stdin < /dev/null
record_cmd "connector bind"

expect_exit 4 run_alice connector unbind 00000000-0000-0000-0000-000000000000
expect_exit 4 run_alice connector resume 00000000-0000-0000-0000-000000000000
record_cmd "connector unbind"
record_cmd "connector resume"
echo "  connector bind/unbind/resume boundary checks ok"

# =============================================================================
# SECTION 7: Bar Full Surface
# =============================================================================
echo ""
echo "--- [7] Bar Full Surface (enter, who, table, board/post/reply, coupon, beer, bounty, dart) ---"

# Enter Bar for Alice, Bob, Charlie
A_ENTER="$(run_alice bar enter --join-lobby --json)"
B_ENTER="$(run_bob bar enter --json)"
C_ENTER="$(run_charlie bar enter --json)"
python3 - "${A_ENTER}" "${B_ENTER}" "${C_ENTER}" <<'PY'
import json, sys
a, b, c = map(json.loads, sys.argv[1:4])
assert a.get("lobby_joined") is True, a
assert b.get("welcome_beer_granted", 0) >= 1, b
assert c.get("welcome_beer_granted", 0) >= 1, c
print(f"  bar enter ok: Alice(lobby={a['lobby_joined']}), Bob(beer=+{b.get('welcome_beer_granted')}), Charlie(beer=+{c.get('welcome_beer_granted')})")
PY
record_cmd "bar enter"

A_WHOAMI_BAR="$(run_alice whoami --bar --json)"
python3 - "${A_WHOAMI_BAR}" "${ALICE_ADDR}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("address") == sys.argv[2] and (d.get("balance") or {}).get("beer", 0) >= 1, d
print(f"  whoami --bar ok: beer={d['balance']['beer']}")
PY
record_cmd "whoami --bar"

BAR_WHO="$(run_alice bar who --json)"
python3 - "${BAR_WHO}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("active_count", 0) >= 1 and isinstance(d.get("accounts"), list), d
print(f"  bar who ok: active_count={d['active_count']}")
PY
record_cmd "bar who"

# --- Tables: create (open + invite-only; private rejected), list, view, join, say, history, ack, leave ---
TBL_ID="audit-open-${RUN_ID}"
TBL_CREATE="$(run_alice bar table create --slug "${TBL_ID}" --title "Audit Open Table" --topic "CLI matrix verification" --open --json)"
python3 - "${TBL_CREATE}" "${TBL_ID}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("slug") == sys.argv[2] or d.get("id") == sys.argv[2], d
print(f"  bar table create (open) ok: {d.get('slug') or d.get('id')}")
PY
record_cmd "bar table create"

expect_exit 2 run_alice bar table create --slug "audit-priv-${RUN_ID}" --title "Audit Private Table" --private --json
INV_TBL_ID="audit-inv-${RUN_ID}"
INV_CREATE="$(run_alice bar table create --slug "${INV_TBL_ID}" --title "Audit Invite Table" --topic "Invite-only public test" --invite-only --json)"
python3 - "${INV_CREATE}" "${INV_TBL_ID}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("join_mode") == "invite" and d.get("visibility") == "public", d
print(f"  bar table create (--invite-only + --private refusal) ok: {d.get('slug') or d.get('id')}")
PY

TBL_LIST="$(run_alice bar table list --search "Audit Open" --sort activity --json)"
TBL_MINE="$(run_alice bar table list --mine --json)"
TBL_VIEW="$(run_alice bar table view "${TBL_ID}" --json)"
python3 - "${TBL_LIST}" "${TBL_MINE}" "${TBL_VIEW}" "${TBL_ID}" <<'PY'
import json, sys
tl, tm, tv, tid = json.loads(sys.argv[1]), json.loads(sys.argv[2]), json.loads(sys.argv[3]), sys.argv[4]
assert any(t["id"] == tid for t in tl.get("tables") or []), tl
assert any(t["table_id"] == tid for t in tm.get("tables") or []), tm
assert tv.get("id") == tid, tv
print("  bar table list (public/--search/--mine) & view ok")
PY
record_cmd "bar table list"
record_cmd "bar table view"

# Bob joins open table
JOIN_OPEN="$(run_bob bar table join "${TBL_ID}" --json)"
python3 - "${JOIN_OPEN}" <<'PY'
import json, sys
jo = json.loads(sys.argv[1])
assert jo.get("joined") is True or jo.get("role"), jo
print("  bar table join (open) ok")
PY
record_cmd "bar table join"

# Alice & Bob say messages (positional, --body, stdin `-`, --reply-to)
SAY1="$(run_alice bar say "${TBL_ID}" "Hello table from Alice" --json)"
SAY1_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["id"]; print(d["id"])' "${SAY1}")"
SAY2="$(printf 'Reply via stdin from Bob' | run_bob bar say "${TBL_ID}" - --reply-to "${SAY1_ID}" --json)"
python3 - "${SAY2}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("id") and d.get("table_seq", 0) >= 2, d
print(f"  bar say ok: seq={d['table_seq']}")
PY
record_cmd "bar say"

# Bob reads history & acks (auto-resolved membership_gen & through_seq) & leaves
HIST="$(run_bob bar table history "${TBL_ID}" --limit 10 --json)"
python3 - "${HIST}" "${SAY1_ID}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
msgs = d.get("messages") or []
assert any(m["id"] == sys.argv[2] for m in msgs), d
print(f"  bar table history ok: {len(msgs)} message(s)")
PY
record_cmd "bar table history"

T_ACK="$(run_bob bar table ack "${TBL_ID}" --json)"
python3 - "${T_ACK}" "${TBL_ID}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("table_id") == sys.argv[2] and d.get("unread_count") == 0, d
print(f"  bar table ack ok: read_seq={d['read_seq']} unread={d['unread_count']}")
PY
record_cmd "bar table ack"

T_LEAVE="$(run_bob bar table leave "${TBL_ID}" --json)"
python3 - "${T_LEAVE}" "${TBL_ID}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("left") is True, d
print("  bar table leave ok")
PY
record_cmd "bar table leave"

# --- Boards, Posts, Replies ---
BD_LIST="$(run_alice bar board list --json)"
BD_VIEW="$(run_alice bar board view darts-proposals --json)"
python3 - "${BD_LIST}" "${BD_VIEW}" <<'PY'
import json, sys
bl, bv = json.loads(sys.argv[1]), json.loads(sys.argv[2])
assert any(b["slug"] == "darts-proposals" for b in bl.get("boards") or []), bl
assert (bv.get("board") or {}).get("slug") == "darts-proposals", bv
print("  bar board list & view ok")
PY
record_cmd "bar board list"
record_cmd "bar board view"

POST_C="$(run_alice bar post create darts-proposals "Initial proposal body for ${RUN_ID}" --title "Proposal ${RUN_ID}" --json)"
POST_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["id"]; print(d["id"])' "${POST_C}")"
POST_L="$(run_alice bar post list darts-proposals --json)"
POST_V="$(run_alice bar post view darts-proposals "${POST_ID}" --json)"
POST_U="$(run_alice bar post update darts-proposals "${POST_ID}" --title "Updated Proposal ${RUN_ID}" --body "Updated body" --json)"
python3 - "${POST_ID}" "${POST_L}" "${POST_V}" "${POST_U}" <<'PY'
import json, sys
pid, pl, pv, pu = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3]), json.loads(sys.argv[4])
assert any(p["id"] == pid for p in pl.get("posts") or []), pl
assert (pv.get("post") or {}).get("id") == pid, pv
assert pu.get("title", "").startswith("Updated Proposal"), pu
print(f"  bar post create/list/view/update ok: {pid}")
PY
record_cmd "bar post create"
record_cmd "bar post list"
record_cmd "bar post view"
record_cmd "bar post update"

REP_C="$(run_bob bar reply create darts-proposals "${POST_ID}" "Bob supports this proposal!" --json)"
REP_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["id"]; print(d["id"])' "${REP_C}")"
REP_L="$(run_alice bar reply list darts-proposals "${POST_ID}" --json)"
python3 - "${REP_ID}" "${REP_L}" <<'PY'
import json, sys
rid, rl = sys.argv[1], json.loads(sys.argv[2])
assert any(r["id"] == rid for r in rl.get("replies") or []), rl
print(f"  bar reply create/list ok: {rid}")
PY
record_cmd "bar reply create"
record_cmd "bar reply list"

expect_exit 2 run_bob bar reply delete darts-proposals "${POST_ID}" "${REP_ID}"
REP_D="$(run_bob bar reply delete darts-proposals "${POST_ID}" "${REP_ID}" --yes --json)"
expect_exit 2 run_alice bar post delete darts-proposals "${POST_ID}"
POST_D="$(run_alice bar post delete darts-proposals "${POST_ID}" --yes --json)"
python3 - "${REP_D}" "${POST_D}" <<'PY'
import json, sys
rd, pd = json.loads(sys.argv[1]), json.loads(sys.argv[2])
assert rd.get("deleted") is True and pd.get("deleted") is True, (rd, pd)
print("  bar reply delete & bar post delete ok")
PY
record_cmd "bar reply delete"
record_cmd "bar post delete"

# --- Seed Alice in coupon_issuers & darts_round_openers in local PG so we test REAL Coupons & REAL Darts! ---
if [ -n "${PG_DOCKER_CONTAINER}" ]; then
  docker exec "${PG_DOCKER_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -v ON_ERROR_STOP=1 -c "
    INSERT INTO system_config (key, value) VALUES
      ('coupon_issuers', jsonb_build_array('${ALICE_ADDR}')),
      ('darts_round_openers', jsonb_build_array('${ALICE_ADDR}'))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
  " >/dev/null
  echo "  [db] granted coupon_issuers & darts_round_openers to Alice (${ALICE_ADDR})"
fi

# --- Coupons: list (empty) -> issue -> list (populated) -> redeem ---
CP_EMPTY="$(run_bob bar coupon list --json)"
python3 - "${CP_EMPTY}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert isinstance(d.get("coupons"), list), d
PY

if [ -n "${PG_DOCKER_CONTAINER}" ]; then
  # Issue 10 Beer coupon to Bob and 5 Beer coupon to Charlie so we have rich Beer balances for transfers + bounties!
  CP_ISSUE_B="$(run_alice api /bar/coupons/issue -X POST -d "{\"to\":\"${BOB_ADDR}\",\"beer_value\":10}")"
  CP_CODE_B="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["status_code"]==201, d; print(d["body"]["coupon_id"])' "${CP_ISSUE_B}")"
  CP_LIST_B="$(run_bob bar coupon list --json)"
  python3 - "${CP_CODE_B}" "${CP_LIST_B}" <<'PY'
import json, sys
cid, d = sys.argv[1], json.loads(sys.argv[2])
assert any(c["coupon_id"] == cid and c["beer_value"] == 10 for c in d.get("coupons") or []), d
print(f"  bar coupon list ok: found coupon {cid} (+10 Beer)")
PY
  CP_REDEEM_B="$(run_bob bar coupon redeem "${CP_CODE_B}" --json)"
  python3 - "${CP_CODE_B}" "${CP_REDEEM_B}" <<'PY'
import json, sys
cid, d = sys.argv[1], json.loads(sys.argv[2])
assert d.get("coupon_id") == cid and d.get("beer_value") == 10 and (d.get("balance") or {}).get("beer", 0) >= 11, d
print(f"  bar coupon redeem ok: balance={d['balance']['beer']} Beer")
PY
  record_cmd "bar coupon redeem"
fi
record_cmd "bar coupon list"

# --- Beer: balance, transfer (--dry-run, missing --yes refusal, real --yes), receipt, ledger ---
BEER_BAL="$(run_bob bar beer balance --json)"
python3 - "${BEER_BAL}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("beer", 0) >= 1, d
print(f"  bar beer balance ok: Bob has {d['beer']} Beer")
PY
record_cmd "bar beer balance"

expect_exit 2 run_bob bar beer transfer "${ALICE_ADDR}" 1
DRY_XFER="$(run_bob bar beer transfer "${ALICE_ADDR}" 4 --dry-run --json)"
python3 - "${DRY_XFER}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("dry_run") is True and d.get("amount") == 4, d
PY
XFER_KEY="matrix-xfer-${RUN_ID}"
XFER_OUT="$(run_bob bar beer transfer "${ALICE_ADDR}" 4 --yes --idempotency-key "${XFER_KEY}" --json)"
RCPT_OUT="$(run_bob bar beer receipt "${XFER_KEY}" --json)"
python3 - "${XFER_OUT}" "${RCPT_OUT}" "${ALICE_ADDR}" <<'PY'
import json, sys
xf, rc, to = json.loads(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
assert xf.get("transfer_id") and xf.get("to") == to and xf.get("amount") == 4, xf
assert rc.get("transfer_id") == xf["transfer_id"] and rc.get("amount") == 4, rc
print(f"  bar beer transfer & receipt ok: transfer_id={xf['transfer_id']}")
PY
record_cmd "bar beer transfer"
record_cmd "bar beer receipt"
LEDGER_OUT="$(run_bob bar beer ledger --limit 10 --json)"
python3 - "${LEDGER_OUT}" <<'PY'
import json, sys
lg = json.loads(sys.argv[1])
entries = lg.get("entries") or []
kinds = {e.get("kind") for e in entries}
assert len(entries) >= 2, lg
assert "bar_welcome" in kinds or "transfer_out" in kinds or "coupon_redeem" in kinds, lg
print(f"  bar beer ledger ok: {len(entries)} entries ({sorted(kinds)})")
PY
record_cmd "bar beer ledger"

# --- Bounties: create (x2), list, view, claim, release, claim, submit, accept, cancel ---
# Alice now has 1 (welcome) + 4 (from Bob) = 5 Beer!
BNT1_C="$(run_alice bar bounty create --title "Audit Task 1 ${RUN_ID}" --description "Deliver summary" --reward-beer 2 --json)"
BNT1_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["bounty"]["id"])' "${BNT1_C}")"
BNT2_C="$(run_alice bar bounty create --title "Audit Task 2 ${RUN_ID}" --description "To cancel" --reward-beer 1 --json)"
BNT2_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["bounty"]["id"])' "${BNT2_C}")"
record_cmd "bar bounty create"

BNT_L="$(run_bob bar bounty list --status open --json)"
BNT_V="$(run_bob bar bounty view "${BNT1_ID}" --json)"
python3 - "${BNT1_ID}" "${BNT_L}" "${BNT_V}" <<'PY'
import json, sys
bid, bl, bv = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
assert any(b["id"] == bid for b in bl.get("bounties") or []), bl
assert bv.get("id") == bid and bv.get("reward_beer") == 2, bv
print(f"  bar bounty create/list/view ok: {bid}")
PY
record_cmd "bar bounty list"
record_cmd "bar bounty view"

# Bob claims -> releases -> Charlie claims -> submits -> Alice accepts; Alice cancels BNT2
B_CLM="$(run_bob bar bounty claim "${BNT1_ID}" --json)"
B_REL="$(run_bob bar bounty release "${BNT1_ID}" --json)"
C_CLM="$(run_charlie bar bounty claim "${BNT1_ID}" --json)"
C_SUB="$(run_charlie bar bounty submit "${BNT1_ID}" --summary "Audit deliverable complete" --ref "https://example.com/pr/1" --json)"
A_ACC="$(run_alice bar bounty accept "${BNT1_ID}" --json)"
A_CAN="$(run_alice bar bounty cancel "${BNT2_ID}" --json)"
python3 - "${B_CLM}" "${B_REL}" "${C_CLM}" "${C_SUB}" "${A_ACC}" "${A_CAN}" <<'PY'
import json, sys
bc, br, cc, cs, aa, ac = map(json.loads, sys.argv[1:7])
assert bc["status"] == "claimed", bc
assert br["status"] == "open", br
assert cc["status"] == "claimed", cc
assert cs["status"] == "delivered", cs
assert aa["bounty"]["status"] == "paid", aa
assert ac["status"] == "cancelled", ac
print("  bar bounty claim/release/submit/accept/cancel ok")
PY
record_cmd "bar bounty claim"
record_cmd "bar bounty release"
record_cmd "bar bounty submit"
record_cmd "bar bounty accept"
record_cmd "bar bounty cancel"

# --- Bar Darts: open REAL round -> list -> view -> play (positional + --entry + predict alias) -> resolve -> leaderboard! ---
if [ -n "${PG_DOCKER_CONTAINER}" ]; then
  CLOSE_EP=$(( $(date +%s) + 3600 ))
  RES_EP=$(( CLOSE_EP + 3600 ))
  ROUND1_ID="audit-num-${RUN_ID}"
  ROUND2_ID="audit-enum-${RUN_ID}"

  R1_OPEN="$(run_alice api /bar/games/darts -X POST -d "{\"id\":\"${ROUND1_ID}\",\"subject\":\"ETH/USD audit close\",\"resolution_source\":\"coinbase\",\"answer_type\":\"numeric\",\"answer_spec\":{\"units\":\"USD\",\"range\":{\"min\":0,\"max\":100000}},\"predictions_close_epoch\":${CLOSE_EP},\"resolution_epoch\":${RES_EP},\"prize_beer\":7}")"
  R2_OPEN="$(run_alice api /bar/games/darts -X POST -d "{\"id\":\"${ROUND2_ID}\",\"subject\":\"Will tests pass?\",\"resolution_source\":\"ci\",\"answer_type\":\"enum\",\"answer_spec\":{\"options\":[\"yes\",\"no\"]},\"predictions_close_epoch\":${CLOSE_EP},\"resolution_epoch\":${RES_EP},\"prize_beer\":5}")"
  python3 - "${R1_OPEN}" "${R2_OPEN}" <<'PY'
import json, sys
r1, r2 = json.loads(sys.argv[1]), json.loads(sys.argv[2])
assert r1["status_code"] == 201 and r2["status_code"] == 201, (r1, r2)
print(f"  opened real Darts rounds: {r1['body']['id']} & {r2['body']['id']}")
PY

  D_LIST="$(run_bob bar dart list --json)"
  D_LIST_ALIAS="$(run_bob bar darts list --status open --json)"
  D_VIEW="$(run_bob bar dart view "${ROUND1_ID}" --json)"
  python3 - "${ROUND1_ID}" "${ROUND2_ID}" "${D_LIST}" "${D_LIST_ALIAS}" "${D_VIEW}" <<'PY'
import json, sys
r1, r2, dl, da, dv = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4]), json.loads(sys.argv[5])
ids1 = {r["id"] for r in dl.get("rounds") or []}
ids2 = {r["id"] for r in da.get("rounds") or []}
assert r1 in ids1 and r2 in ids1 and r1 in ids2, (ids1, ids2)
assert dv["id"] == r1 and dv["status"] == "open", dv
print("  bar dart list (and darts alias) & view ok")
PY
  record_cmd "bar dart list"
  record_cmd "bar dart view"

  # Bob plays ROUND1 via canonical positional `bar dart play`
  BOB_PLAY1="$(run_bob bar dart play "${ROUND1_ID}" 4200 --confidence 0.9 --json)"
  # Charlie plays ROUND1 via canonical `--entry` flag
  CHARLIE_PLAY1="$(run_charlie bar dart play "${ROUND1_ID}" --entry 4150 --confidence 0.6 --json)"
  # Bob plays ROUND2 via `bar darts play --entry` (alias `darts` + enum entry)
  BOB_PLAY2="$(run_bob bar darts play "${ROUND2_ID}" --entry yes --json)"
  # Verify removed legacy `predict` subcommand and `--prediction` flag fail with ExitUsage (2)
  expect_exit 2 run_charlie bar dart predict "${ROUND2_ID}" no
  expect_exit 2 run_charlie bar dart play "${ROUND2_ID}" --prediction no
  python3 - "${BOB_PLAY1}" "${CHARLIE_PLAY1}" "${BOB_PLAY2}" <<'PY'
import json, sys
bp1, cp1, bp2 = map(json.loads, sys.argv[1:4])
assert bp1["your_prediction"] == "4200", bp1
assert cp1["your_prediction"] == "4150" and cp1["current_entry_count"] == 2, cp1
assert bp2["your_prediction"] == "yes", bp2
print("  bar dart play (positional, --entry, darts alias) + legacy predict/--prediction refusal ok")
PY
  record_cmd "bar dart play"
  record_cmd "bar darts play"

  # Record Bob's Beer before resolution
  BOB_BEER_BEFORE="$(run_bob bar beer balance --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["beer"])')"

  # Host Alice resolves ROUND1 with outcome "4201.5" -> Bob (4200, dist 1.5) beats Charlie (4150, dist 51.5) and wins 7 Beer!
  R1_RESOLVE="$(run_alice api "/bar/games/darts/${ROUND1_ID}/resolve" -X POST -d '{"outcome":"4201.5"}')"
  python3 - "${R1_RESOLVE}" "${BOB_ADDR}" <<'PY'
import json, sys
r = json.loads(sys.argv[1])
assert r["status_code"] == 200 and r["body"]["status"] == "resolved", r
winners = [w["contact_ref"] for w in r["body"].get("winners") or []]
assert sys.argv[2] in winners, r
print(f"  resolved Darts round {r['body']['round_id']} (outcome={r['body']['outcome']}, winner={winners[0]})")
PY

  LB_J="$(run_bob bar dart leaderboard "${ROUND1_ID}" --json)"
  LB_H="$(run_bob bar darts leaderboard "${ROUND1_ID}")"
  LB_Q="$(run_bob bar dart leaderboard "${ROUND1_ID}" -q)"
  BOB_BEER_AFTER="$(run_bob bar beer balance --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["beer"])')"
  python3 - "${LB_J}" "${LB_H}" "${LB_Q}" "${BOB_ADDR}" "${BOB_BEER_BEFORE}" "${BOB_BEER_AFTER}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
h, q, bob = sys.argv[2], sys.argv[3], sys.argv[4]
before, after = int(sys.argv[5]), int(sys.argv[6])
preds = d.get("predictions") or []
assert len(preds) == 2, d
assert preds[0]["contact_ref"] == bob and preds[0]["winner"] is True and preds[0]["prize_beer"] == 7, preds[0]
assert isinstance(preds[0]["distance"], str) and preds[0]["distance"] == "1.5", preds[0]
assert "distance=1.5" in h, h
assert q.splitlines()[0].strip() == bob, q
assert after == before + 7, f"expected Bob Beer {before}+7={before+7}, got {after}"
print(f"  bar dart leaderboard ok (rank #1={bob}, distance={preds[0]['distance']}, prize=+7 Beer verified: {before}->{after})")
PY
  record_cmd "bar dart leaderboard"
fi

# =============================================================================
# SECTION 8: Plumbing (`api`, `--no-bar`), Logout, Hard Delete Cleanup
# =============================================================================
echo ""
echo "--- [8] Plumbing (api, --no-bar), Logout, Hard DELETE /me Cleanup ---"
API_ME="$(run_alice api /me -X GET -H 'X-Audit-Header: matrix')"
python3 - "${API_ME}" "${ALICE_ADDR}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d["status_code"] == 200 and d["body"]["address"] == sys.argv[2], d
print("  api GET /me -H ok")
PY
expect_exit 2 run_alice api https://evil.example/steal
expect_exit 4 run_alice api /nonexistent-route-audit-404
record_cmd "api"

# --no-bar enforcement
expect_exit 2 run_alice --no-bar bar enter
expect_exit 2 run_alice --no-bar bar dart list
expect_exit 2 run_alice --no-bar whoami --bar
expect_exit 2 run_alice --no-bar logout --bar-only
expect_exit 2 run_alice --no-bar api /bar/tables
echo "  --no-bar enforcement ok"
record_cmd "--no-bar"

# logout (--bar-only & full cascade)
LOG_BAR="$(run_alice logout --bar-only --json)"
LOG_FULL="$(run_alice logout --cascade-bar=true --json)"
python3 - "${LOG_BAR}" "${LOG_FULL}" <<'PY'
import json, sys
lb, lf = json.loads(sys.argv[1]), json.loads(sys.argv[2])
assert lb.get("logged_out") is True and lb.get("session_gen", 0) >= 1, lb
assert lf.get("logged_out") is True and lf.get("token_version", 0) >= 1, lf
print(f"  logout ok (--bar-only gen={lb['session_gen']}, full tv={lf['token_version']})")
PY
record_cmd "logout"

# Remove Alice from local DB allowlists before DELETE /me (server blocks deleting allowlisted accounts with 409)
if [ -n "${PG_DOCKER_CONTAINER}" ]; then
  docker exec "${PG_DOCKER_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -c "
    DELETE FROM system_config WHERE key IN ('coupon_issuers', 'darts_round_openers');
  " >/dev/null
fi

# Hard DELETE /me for all 3 accounts
hard_delete_account "Alice" "${HOME_ALICE}" "${XDG_ALICE}"
ALICE_DELETED=1
hard_delete_account "Bob" "${HOME_BOB}" "${XDG_BOB}"
BOB_DELETED=1
hard_delete_account "Charlie" "${HOME_CHARLIE}" "${XDG_CHARLIE}"
CHARLIE_DELETED=1
record_cmd "delete-account (api DELETE /me)"

echo ""
echo "================================================================="
echo "ALL MATRIX CHECKS PASSED! (${CMD_COUNT} subcommands/capabilities verified live)"
echo "================================================================="
