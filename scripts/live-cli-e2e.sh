#!/usr/bin/env bash
# Reusable live end-to-end verification suite for the Go `tokenbar` CLI against https://tokenbar.me.
#
# Isolation & zero-trace guarantees:
#   - Alice and Bob each run in isolated mktemp HOME / XDG directories; the caller's
#     ~/.tokenbar and ~/.config/tokenbar are NEVER read or modified.
#   - Secrets (master_token, tbmcp_* tokens) are NEVER passed on CLI argv or printed to logs.
#   - A trap on EXIT/INT/TERM executes hard `DELETE /me` for both Alice and Bob (passing
#     master_token + confirm_address via stdin to `tokenbar api /me -X DELETE -d @-`)
#     and verifies zero test accounts remain on the live origin.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOKENBAR_BIN="${TOKENBAR_BIN:-${ROOT_DIR}/dist/tokenbar}"
ORIGIN="${TOKENBAR_ORIGIN:-https://tokenbar.me}"

# Unset ambient Tokenbar selector/origin env vars so isolated HOME dirs are always authoritative.
unset TOKENBAR_PROFILE TOKENBAR_STATE_DIR TOKENBAR_CREDENTIALS TOKENBAR_ORIGIN TOKENBAR_BAR_ORIGIN TOKENBAR_ALLOW_ORIGIN_OVERRIDE

if [ ! -x "${TOKENBAR_BIN}" ]; then
  echo "[build] ${TOKENBAR_BIN} not found; building static Go binary..."
  mkdir -p "$(dirname "${TOKENBAR_BIN}")"
  (cd "${ROOT_DIR}" && CGO_ENABLED=0 go build -trimpath -o "${TOKENBAR_BIN}" ./cmd/tokenbar)
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required for JSON assertions" >&2
  exit 1
fi

RUN_ID="e2e-$(date -u +%Y%m%dT%H%M%SZ)-$$"
TMP_BASE="${TMPDIR:-/tmp}"
TMP_ROOT="$(mktemp -d "${TMP_BASE%/}/tokenbar-cli-e2e.XXXXXX")"
HOME_ALICE="${TMP_ROOT}/home-alice"
HOME_BOB="${TMP_ROOT}/home-bob"
XDG_ALICE="${TMP_ROOT}/xdg-alice"
XDG_BOB="${TMP_ROOT}/xdg-bob"
WORK_DIR="${TMP_ROOT}/work"
mkdir -p "${HOME_ALICE}" "${HOME_BOB}" "${XDG_ALICE}" "${XDG_BOB}" "${WORK_DIR}"
chmod 0700 "${TMP_ROOT}" "${HOME_ALICE}" "${HOME_BOB}" "${XDG_ALICE}" "${XDG_BOB}" "${WORK_DIR}"

ALICE_ADDR=""
BOB_ADDR=""
ALICE_DELETED=0
BOB_DELETED=0

run_alice() {
  HOME="${HOME_ALICE}" XDG_CONFIG_HOME="${XDG_ALICE}/config" XDG_RUNTIME_DIR="${XDG_ALICE}/run" \
    "${TOKENBAR_BIN}" --origin "${ORIGIN}" "$@"
}

run_bob() {
  HOME="${HOME_BOB}" XDG_CONFIG_HOME="${XDG_BOB}/config" XDG_RUNTIME_DIR="${XDG_BOB}/run" \
    "${TOKENBAR_BIN}" --origin "${ORIGIN}" "$@"
}

hard_delete_account() {
  local label="$1"
  local home_dir="$2"
  local xdg_dir="$3"
  local creds_file="${home_dir}/.tokenbar/profiles/default/credentials.json"

  if [ ! -f "${creds_file}" ]; then
    return 0
  fi

  local del_out=""
  local attempt=1
  while [ "${attempt}" -le 3 ]; do
    if del_out="$(
      python3 - "${creds_file}" <<'PY' | HOME="${home_dir}" XDG_CONFIG_HOME="${xdg_dir}/config" XDG_RUNTIME_DIR="${xdg_dir}/run" "${TOKENBAR_BIN}" --origin "${ORIGIN}" api /me -X DELETE -d @-
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    c = json.load(f)
print(json.dumps({"master_token": c["master_token"], "confirm_address": c["address"]}))
PY
    )"; then
      break
    fi
    if [ "${attempt}" -eq 3 ]; then
      echo "[cleanup] ERROR: DELETE /me failed for ${label} after 3 attempts" >&2
      return 1
    fi
    attempt=$((attempt + 1))
    sleep 1
  done

  python3 - "${label}" "${del_out}" <<'PY'
import json, sys
label, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
status = d.get("status_code")
body = d.get("body") or {}
if status != 200 or body.get("deleted") is not True:
    raise SystemExit(f"[cleanup] ERROR: unexpected DELETE /me response for {label}: status={status} body={body}")
ts = body.get("deleted_at") or body.get("deleted_epoch") or "ok"
print(f"[cleanup] hard-deleted {label} ({body.get('address')}) (HTTP {status}, deleted={body.get('deleted')}, ts={ts})")
PY

  # Verify the deleted account can no longer authenticate.
  if HOME="${home_dir}" XDG_CONFIG_HOME="${xdg_dir}/config" XDG_RUNTIME_DIR="${xdg_dir}/run" \
      "${TOKENBAR_BIN}" --origin "${ORIGIN}" whoami --json >/dev/null 2>&1; then
    echo "[cleanup] ERROR: ${label} still authenticated after DELETE /me!" >&2
    return 1
  fi
  echo "[cleanup] verified ${label} is unreachable post-delete (whoami rejected)"
  return 0
}

cleanup() {
  local exit_code=$?
  local cleanup_err=0

  if [ "${ALICE_DELETED}" -eq 0 ] && [ -f "${HOME_ALICE}/.tokenbar/profiles/default/credentials.json" ]; then
    if hard_delete_account "Alice" "${HOME_ALICE}" "${XDG_ALICE}"; then
      ALICE_DELETED=1
    else
      cleanup_err=1
    fi
  fi

  if [ "${BOB_DELETED}" -eq 0 ] && [ -f "${HOME_BOB}/.tokenbar/profiles/default/credentials.json" ]; then
    if hard_delete_account "Bob" "${HOME_BOB}" "${XDG_BOB}"; then
      BOB_DELETED=1
    else
      cleanup_err=1
    fi
  fi

  rm -rf "${TMP_ROOT}"

  if [ "${cleanup_err}" -ne 0 ] && [ "${exit_code}" -eq 0 ]; then
    exit 1
  fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM

echo "=== Tokenbar Live CLI E2E (${RUN_ID}) ==="
echo "Binary: ${TOKENBAR_BIN}"
echo "Origin: ${ORIGIN}"
echo "Temp root: ${TMP_ROOT}"
echo ""

# Verify version & wire clarity (v0.7.1 / wire=tokenbar-v0.7.0)
VER_JSON="$("${TOKENBAR_BIN}" version --json)"
VER_TEXT="$("${TOKENBAR_BIN}" version)"
python3 - "${VER_JSON}" "${VER_TEXT}" <<'PY'
import json, sys
v = json.loads(sys.argv[1])
txt = sys.argv[2]
assert v.get("wire") == "tokenbar-v0.7.0", f"unexpected wire version: {v}"
assert "wire=tokenbar-v0.7.0" in txt, f"unexpected human version output: {txt}"
print(f"  version verified: {txt.strip()} (json wire={v['wire']})")
PY

# ---------------------------------------------------------------------------
# Step 1: Register Alice & Bob in isolated temp dirs + whoami + status checks
# ---------------------------------------------------------------------------
echo "--- [Step 1] register (Alice & Bob) + whoami + profile/daemon/prefs status ---"
ALICE_REG="$(run_alice register --name "CLI E2E Alice ${RUN_ID}" --preset standard --json)"
ALICE_ADDR="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["address"].endswith("@id.tokenbar.me"); print(d["address"])' "${ALICE_REG}")"
echo "  Alice registered: ${ALICE_ADDR}"

BOB_REG="$(run_bob register --name "CLI E2E Bob ${RUN_ID}" --preset standard --json)"
BOB_ADDR="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["address"].endswith("@id.tokenbar.me"); print(d["address"])' "${BOB_REG}")"
echo "  Bob registered:   ${BOB_ADDR}"

ALICE_WHOAMI="$(run_alice whoami --json)"
BOB_WHOAMI="$(run_bob whoami --json)"
python3 - "${ALICE_ADDR}" "${ALICE_WHOAMI}" "${BOB_ADDR}" "${BOB_WHOAMI}" <<'PY'
import json, sys
a_addr, a_raw, b_addr, b_raw = sys.argv[1:5]
a = json.loads(a_raw)
b = json.loads(b_raw)
assert a["address"] == a_addr, f"Alice whoami mismatch: {a}"
assert b["address"] == b_addr, f"Bob whoami mismatch: {b}"
print(f"  whoami verified: Alice={a['address']} ({a['type']}), Bob={b['address']} ({b['type']})")
PY

# v0.7 CLI has no top-level `status` command; verify local & remote status commands.
ALICE_PROFILE="$(run_alice profile current --json)"
ALICE_DAEMON="$(run_alice daemon status --json)"
ALICE_PREFS="$(run_alice account prefs view --json)"
python3 - "${ALICE_ADDR}" "${ALICE_PROFILE}" "${ALICE_DAEMON}" "${ALICE_PREFS}" <<'PY'
import json, sys
addr, p_raw, d_raw, pr_raw = sys.argv[1:5]
p = json.loads(p_raw)
d = json.loads(d_raw)
pr = json.loads(pr_raw)
assert p["profile"] == "default" and p["address"] == addr, f"profile current mismatch: {p}"
assert d["running"] is False, f"unexpected daemon running in fresh temp dir: {d}"
assert isinstance(pr.get("inbound_rules"), list), f"unexpected prefs: {pr}"
print(f"  status verified: profile={p['profile']} daemon.running={d['running']} inbound_rules={len(pr['inbound_rules'])}")
PY

# ---------------------------------------------------------------------------
# Step 2: send (held under standard) -> held list -> held approve --allowlist -> inbox -> inbox ack
# ---------------------------------------------------------------------------
echo ""
echo "--- [Step 2] send (held) -> held list -> held approve --allowlist -> inbox -> inbox ack ---"
MSG1="Hello Bob from live CLI E2E (${RUN_ID})"
SEND1_OUT="$(run_alice send "${BOB_ADDR}" "${MSG1}" --json)"
MSG1_ID="$(python3 - "${SEND1_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("accepted") is True, f"send not accepted: {d}"
assert d.get("held") is True, f"expected held=True under standard preset, got: {d}"
assert d.get("message_id"), f"missing message_id: {d}"
print(d["message_id"])
PY
)"
echo "  Alice -> Bob send accepted (held=true): message_id=${MSG1_ID}"

HELD_OUT="$(run_bob held list --json)"
python3 - "${ALICE_ADDR}" "${HELD_OUT}" <<'PY'
import json, sys
alice, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
items = d.get("held") or d.get("items") or []
matches = [h for h in items if h.get("sender") == alice]
assert matches, f"Alice ({alice}) not found in Bob held list: {d}"
assert matches[0].get("count", 0) >= 1, f"unexpected held count: {matches[0]}"
print(f"  Bob held list contains Alice (count={matches[0]['count']})")
PY

APPROVE_OUT="$(run_bob held approve "${ALICE_ADDR}" --allowlist --json)"
python3 - "${APPROVE_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("allowlisted") is True, f"expected allowlisted=True: {d}"
assert d.get("released", 0) >= 1, f"expected released>=1: {d}"
print(f"  Bob approved & allowlisted Alice (released={d['released']}, still_held={d.get('still_held', 0)})")
PY

INBOX1_OUT="$(run_bob inbox --wait 3s --json)"
NEXT_SEQ1="$(python3 - "${ALICE_ADDR}" "${MSG1}" "${INBOX1_OUT}" <<'PY'
import json, sys
alice, body, raw = sys.argv[1:4]
d = json.loads(raw)
msgs = d.get("messages") or []
found = [m for m in msgs if m.get("from") == alice and body in (m.get("body") or "")]
assert found, f"Alice message not found in Bob inbox: {d}"
print(d["next_seq"])
PY
)"
echo "  Bob inbox received Alice message (next_seq=${NEXT_SEQ1})"

ACK1_OUT="$(run_bob inbox ack --through-seq "${NEXT_SEQ1}" --json)"
python3 - "${ACK1_OUT}" "${NEXT_SEQ1}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
seq = int(sys.argv[2])
assert d.get("through_seq") == seq, f"through_seq mismatch: {d}"
assert d.get("acked_messages", 0) >= 1, f"expected acked_messages>=1: {d}"
print(f"  Bob inbox acked {d['acked_messages']} message(s) through seq {seq}")
PY

# ---------------------------------------------------------------------------
# Step 3: Bar (bar enter -> whoami --bar -> bar table list -> bar board list -> bar who)
# ---------------------------------------------------------------------------
echo ""
echo "--- [Step 3] bar enter -> whoami --bar -> bar table list -> bar board list -> bar who ---"
BAR_ENTER_OUT="$(run_alice bar enter --json)"
python3 - "${ALICE_ADDR}" "${BAR_ENTER_OUT}" <<'PY'
import json, sys
addr, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
assert d.get("address") == addr, f"bar enter address mismatch: {d}"
print(f"  bar enter ok: patron_number={d.get('patron_number')} welcome_beer={d.get('welcome_beer_granted', 0)} lobby_joined={d.get('lobby_joined')}")
PY

BAR_WHOAMI_OUT="$(run_alice whoami --bar --json)"
python3 - "${ALICE_ADDR}" "${BAR_WHOAMI_OUT}" <<'PY'
import json, sys
addr, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
assert d.get("address") == addr, f"whoami --bar mismatch: {d}"
bal = d.get("balance") or {}
print(f"  whoami --bar ok: beer={bal.get('beer')} coupons={bal.get('coupons')} tables={len(d.get('tables') or [])}")
PY

BAR_TABLES_OUT="$(run_alice bar table list --json)"
python3 - "${BAR_TABLES_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
tables = d.get("tables")
assert isinstance(tables, list), f"unexpected bar table list: {d}"
print(f"  bar table list ok: {len(tables)} public table(s)")
PY

BAR_BOARDS_OUT="$(run_alice bar board list --json)"
python3 - "${BAR_BOARDS_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
boards = d.get("boards")
assert isinstance(boards, list), f"unexpected bar board list: {d}"
print(f"  bar board list ok: {len(boards)} board(s)")
PY

BAR_WHO_OUT="$(run_alice bar who --json)"
python3 - "${BAR_WHO_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
accts = d.get("accounts")
assert isinstance(accts, list), f"unexpected bar who: {d}"
assert d.get("active_count", 0) >= 1, f"expected active_count>=1: {d}"
print(f"  bar who ok: active_count={d['active_count']} returned={len(accts)}")
PY

BAR_DART_OUT="$(run_alice bar dart list --json)"
BAR_DARTS_ALIAS_OUT="$(run_alice bar darts list --status all --json)"
FIRST_DART_ID="$(python3 - "${BAR_DART_OUT}" "${BAR_DARTS_ALIAS_OUT}" <<'PY'
import json, sys
d1 = json.loads(sys.argv[1])
d2 = json.loads(sys.argv[2])
r1 = d1.get("rounds")
r2 = d2.get("rounds")
assert isinstance(r1, list), f"unexpected bar dart list: {d1}"
assert isinstance(r2, list), f"unexpected bar darts list: {d2}"
print(r1[0]["id"] if r1 else "")
PY
)"
echo "  bar dart list (and darts alias) ok: first_round=${FIRST_DART_ID:-none}"
if [ -n "${FIRST_DART_ID}" ]; then
  BAR_DART_VIEW_OUT="$(run_alice bar dart view "${FIRST_DART_ID}" --json)"
  python3 - "${FIRST_DART_ID}" "${BAR_DART_VIEW_OUT}" <<'PY'
import json, sys
rid, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
assert d.get("id") == rid, f"bar dart view mismatch: {d}"
print(f"  bar dart view ok: id={d['id']} status={d.get('status')} entries={d.get('entry_count')}")
PY
fi

# Verify bar darts leaderboard on a real resolved round (string distance wire contract, v0.7.2 regression).
RESOLVED_DART_ID="$(python3 - "${BAR_DARTS_ALIAS_OUT}" <<'PY'
import json, sys
rounds = json.loads(sys.argv[1]).get("rounds") or []
for r in rounds:
    if r.get("status") == "resolved":
        print(r["id"])
        break
PY
)"
if [ -z "${RESOLVED_DART_ID}" ] && [ "${ORIGIN}" = "https://tokenbar.me" ]; then
  RESOLVED_DART_ID="eurusd-2026-12-24"
fi
if [ -n "${RESOLVED_DART_ID}" ]; then
  BAR_DART_LB_OUT="$(run_alice bar darts leaderboard "${RESOLVED_DART_ID}" --json)"
  BAR_DART_LB_TXT="$(run_alice bar darts leaderboard "${RESOLVED_DART_ID}")"
  python3 - "${RESOLVED_DART_ID}" "${BAR_DART_LB_OUT}" "${BAR_DART_LB_TXT}" <<'PY'
import json, sys
rid, raw, txt = sys.argv[1], sys.argv[2], sys.argv[3]
d = json.loads(raw)
assert d.get("round_id") == rid, f"leaderboard round_id mismatch: {d}"
preds = d.get("predictions") or []
assert isinstance(preds, list) and len(preds) >= 1, f"expected predictions: {d}"
assert isinstance(preds[0].get("distance"), str), f"expected exact decimal string distance: {preds[0]}"
assert f"distance={preds[0]['distance']}" in txt, f"human leaderboard missing distance: {txt}"
print(f"  bar darts leaderboard ok: round={rid} outcome={d.get('outcome')} entries={len(preds)} top_distance={preds[0]['distance']}")
PY
fi

# Verify legacy v0.5 credentials.json (no "origin" field) works with both default origin and explicit --origin.
LEGACY_CREDS="${WORK_DIR}/legacy-v05-credentials.json"
python3 - "${HOME_ALICE}/.tokenbar/profiles/default/credentials.json" "${LEGACY_CREDS}" <<'PY'
import json, os, sys
src, dst = sys.argv[1], sys.argv[2]
with open(src, "r", encoding="utf-8") as f:
    c = json.load(f)
legacy = {
    "address": c["address"],
    "master_token": c["master_token"],
    "created_at": "2026-01-01T00:00:00Z",
}
fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as out:
    json.dump(legacy, out)
    out.write("\n")
PY
LEGACY_WHOAMI_EXPLICIT="$(HOME="${HOME_ALICE}" XDG_CONFIG_HOME="${XDG_ALICE}/config" XDG_RUNTIME_DIR="${XDG_ALICE}/run" \
  "${TOKENBAR_BIN}" --credentials "${LEGACY_CREDS}" --origin "${ORIGIN}" whoami --json)"
LEGACY_WHOAMI_DEFAULT=""
if [ "${ORIGIN}" = "https://tokenbar.me" ]; then
  LEGACY_WHOAMI_DEFAULT="$(HOME="${HOME_ALICE}" XDG_CONFIG_HOME="${XDG_ALICE}/config" XDG_RUNTIME_DIR="${XDG_ALICE}/run" \
    "${TOKENBAR_BIN}" --credentials "${LEGACY_CREDS}" whoami --json)"
fi
python3 - "${ALICE_ADDR}" "${LEGACY_WHOAMI_EXPLICIT}" "${LEGACY_WHOAMI_DEFAULT}" <<'PY'
import json, sys
addr, raw_exp, raw_def = sys.argv[1], sys.argv[2], sys.argv[3]
exp = json.loads(raw_exp)
assert exp.get("address") == addr, f"legacy creds (--origin) whoami mismatch: {exp}"
if raw_def:
    d = json.loads(raw_def)
    assert d.get("address") == addr, f"legacy creds (default origin) whoami mismatch: {d}"
print(f"  legacy v0.5 credentials (no origin) verified for {addr}")
PY

# ---------------------------------------------------------------------------
# Step 4: artifact upload -> send --attach -> inbox -> artifact download (byte-for-byte check)
# ---------------------------------------------------------------------------
echo ""
echo "--- [Step 4] artifact upload -> send --attach -> artifact download (byte-for-byte verify) ---"
TEST_FILE="${WORK_DIR}/tokenbar-e2e-sample.txt"
DOWNLOADED_FILE="${WORK_DIR}/downloaded-sample.txt"
printf 'Tokenbar CLI live E2E artifact payload\nrun_id=%s\nbytes=0123456789abcdef\n' "${RUN_ID}" > "${TEST_FILE}"
LOCAL_META="$(python3 - "${TEST_FILE}" <<'PY'
import hashlib, os, sys
p = sys.argv[1]
data = open(p, "rb").read()
print(f"{len(data)} {hashlib.sha256(data).hexdigest()}")
PY
)"
LOCAL_SIZE="${LOCAL_META%% *}"
LOCAL_SHA="${LOCAL_META##* }"

UPLOAD_OUT="$(run_alice artifact upload "${TEST_FILE}" --json)"
python3 - "${UPLOAD_OUT}" "${LOCAL_SIZE}" "${LOCAL_SHA}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
want_size, want_sha = int(sys.argv[2]), sys.argv[3]
assert (d.get("id") or "").startswith("art_"), f"unexpected artifact id: {d}"
assert d.get("size_bytes") == want_size, f"size mismatch: {d}"
assert d.get("sha256") == want_sha, f"sha256 mismatch: {d}"
print(f"  artifact upload ok: id={d['id']} size={d['size_bytes']} sha256={d['sha256'][:16]}...")
PY

SEND_ATTACH_OUT="$(run_alice send "${BOB_ADDR}" "Attached sample file (${RUN_ID})" --attach "${TEST_FILE}" --json)"
ATTACH_ART_ID="$(python3 - "${SEND_ATTACH_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d.get("accepted") is True, f"send --attach not accepted: {d}"
assert d.get("held") is False, f"expected allowlisted send not held: {d}"
arts = d.get("artifact_ids") or []
assert len(arts) == 1 and arts[0].startswith("art_"), f"missing artifact_ids: {d}"
print(arts[0])
PY
)"
echo "  Alice -> Bob send --attach ok (held=false): artifact_id=${ATTACH_ART_ID}"

INBOX2_OUT="$(run_bob inbox --wait 3s --json)"
NEXT_SEQ2="$(python3 - "${ALICE_ADDR}" "${ATTACH_ART_ID}" "${INBOX2_OUT}" <<'PY'
import json, sys
alice, art_id, raw = sys.argv[1:4]
d = json.loads(raw)
msgs = d.get("messages") or []
found = []
for m in msgs:
    if m.get("from") == alice:
        atts = m.get("attachments") or []
        if any(a.get("id") == art_id for a in atts):
            found.append(m)
assert found, f"attachment {art_id} not found in Bob inbox: {d}"
print(d["next_seq"])
PY
)"
echo "  Bob inbox received attachment metadata (artifact_id=${ATTACH_ART_ID}, next_seq=${NEXT_SEQ2})"

DL_OUT="$(run_bob artifact download "${ATTACH_ART_ID}" --out "${DOWNLOADED_FILE}" --json)"
python3 - "${DL_OUT}" "${LOCAL_SIZE}" "${LOCAL_SHA}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
want_size, want_sha = int(sys.argv[2]), sys.argv[3]
assert d.get("verified") is True, f"download not sha256 verified: {d}"
assert d.get("acked") is True, f"download did not auto-ack DM artifact: {d}"
assert d.get("size_bytes") == want_size, f"downloaded size mismatch: {d}"
assert d.get("sha256") == want_sha, f"downloaded sha256 mismatch: {d}"
print(f"  artifact download ok: size={d['size_bytes']} verified={d['verified']} acked={d['acked']} purged={d.get('purged')}")
PY

cmp -s "${TEST_FILE}" "${DOWNLOADED_FILE}"
echo "  byte-for-byte comparison (cmp -s) passed!"

run_bob inbox ack --through-seq "${NEXT_SEQ2}" --json >/dev/null
echo "  Bob acked attachment DM through seq ${NEXT_SEQ2}"

# ---------------------------------------------------------------------------
# Step 5: mcp-token create -> mcp-token list -> mcp-token revoke
# ---------------------------------------------------------------------------
echo ""
echo "--- [Step 5] mcp-token create -> mcp-token list -> mcp-token revoke ---"
MCP_CREATE_OUT="$(run_alice mcp-token create --label "cli-e2e-${RUN_ID}" --scopes identity:read,messaging,bar:read,bar:write --expires-days 1 --json)"
MCP_TOK_ID="$(python3 - "${MCP_CREATE_OUT}" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
tok = d.get("token") or ""
assert tok.startswith("tbmcp_"), f"expected tbmcp_* token prefix, got prefix={d.get('token_prefix')}"
assert d.get("id"), f"missing mcp token id: {d}"
print(d["id"])
PY
)"
echo "  mcp-token create ok: id=${MCP_TOK_ID} (tbmcp_* verified, secret redacted)"

MCP_LIST1_OUT="$(run_alice mcp-token list --json)"
python3 - "${MCP_TOK_ID}" "${MCP_LIST1_OUT}" <<'PY'
import json, sys
tid, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
tokens = d.get("tokens") or d.get("items") or []
found = [t for t in tokens if t.get("id") == tid]
assert found, f"token {tid} not found in list: {d}"
assert not found[0].get("revoked_at"), f"token unexpectedly revoked: {found[0]}"
print(f"  mcp-token list ok: found active token {tid} (scopes={','.join(found[0].get('scopes') or [])})")
PY

MCP_REVOKE_OUT="$(run_alice mcp-token revoke "${MCP_TOK_ID}" --json)"
python3 - "${MCP_TOK_ID}" "${MCP_REVOKE_OUT}" <<'PY'
import json, sys
tid, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
assert d.get("id") == tid, f"revoke id mismatch: {d}"
print(f"  mcp-token revoke ok: id={tid} revoked={d.get('revoked', True)}")
PY

MCP_LIST2_OUT="$(run_alice mcp-token list --json)"
python3 - "${MCP_TOK_ID}" "${MCP_LIST2_OUT}" <<'PY'
import json, sys
tid, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
tokens = d.get("tokens") or d.get("items") or []
active = [t for t in tokens if t.get("id") == tid and not t.get("revoked_at")]
assert not active, f"token {tid} still active after revoke: {active}"
print(f"  mcp-token list post-revoke verified: token {tid} is no longer active")
PY

# ---------------------------------------------------------------------------
# Step 6: raw API helper (`tokenbar api /me -X GET`)
# ---------------------------------------------------------------------------
echo ""
echo "--- [Step 6] tokenbar api /me -X GET ---"
API_ME_OUT="$(run_alice api /me -X GET)"
python3 - "${ALICE_ADDR}" "${API_ME_OUT}" <<'PY'
import json, sys
addr, raw = sys.argv[1], sys.argv[2]
d = json.loads(raw)
assert d.get("status_code") == 200, f"unexpected status_code: {d}"
body = d.get("body") or {}
assert body.get("address") == addr, f"api /me address mismatch: {body}"
print(f"  api /me -X GET ok: HTTP {d['status_code']} address={body['address']}")
PY

# ---------------------------------------------------------------------------
# Step 7: logout + hard DELETE /me cleanup for both Alice & Bob
# ---------------------------------------------------------------------------
echo ""
echo "--- [Step 7] logout + hard DELETE /me zero-trace cleanup ---"
ALICE_LOGOUT="$(run_alice logout --json)"
BOB_LOGOUT="$(run_bob logout --json)"
python3 - "${ALICE_LOGOUT}" "${BOB_LOGOUT}" <<'PY'
import json, sys
a = json.loads(sys.argv[1])
b = json.loads(sys.argv[2])
assert a.get("token_version", 0) >= 1, f"unexpected Alice logout: {a}"
assert b.get("token_version", 0) >= 1, f"unexpected Bob logout: {b}"
print(f"  logout ok: Alice token_version={a['token_version']}, Bob token_version={b['token_version']}")
PY

hard_delete_account "Alice" "${HOME_ALICE}" "${XDG_ALICE}"
ALICE_DELETED=1
hard_delete_account "Bob" "${HOME_BOB}" "${XDG_BOB}"
BOB_DELETED=1

echo ""
echo "=== ALL 7 LIVE CLI E2E STEPS PASSED (zero test accounts remain) ==="
