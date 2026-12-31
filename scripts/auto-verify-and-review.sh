#!/usr/bin/env bash
# scripts/auto-verify-and-review.sh — Mechanical Pre-Push Gate for tokenbar-cli:
#   1. Clean tracked worktree check & immutable HEAD SHA binding
#   2. Full Go (-race), TypeScript (build + typecheck + tests), and Python checks
#   3. Automated 2-model external diff review (Opus 5.6 Bedrock + GPT-6.3 Astra Azure via local LiteLLM)
#      with Ownership-Boundary & Real-World SOTA rubric -> `.ship-receipts/<sha12>.review.json`
#
# Usage:
#   bash scripts/auto-verify-and-review.sh [base_ref] [--push]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

BASE_REF=""
AUTO_PUSH=0
for arg in "$@"; do
  case "$arg" in
    --push) AUTO_PUSH=1 ;;
    -*) echo "[auto-gate-cli] ERROR: unknown flag '$arg'" >&2; exit 2 ;;
    *)
      if [ -n "$BASE_REF" ]; then
        echo "[auto-gate-cli] ERROR: unexpected extra argument '$arg'" >&2; exit 2
      fi
      BASE_REF="$arg"
      ;;
  esac
done

if ! GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false diff --quiet || \
   ! GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false diff --cached --quiet; then
  echo "[auto-gate-cli] ERROR: tracked worktree has uncommitted changes. Commit first." >&2
  exit 2
fi

if [ "$AUTO_PUSH" -eq 1 ]; then
  if [ -n "$BASE_REF" ] && [ "$BASE_REF" != "origin/main" ]; then
    echo "[auto-gate-cli] ERROR: --push must bind review base to origin/main." >&2
    exit 2
  fi
  GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false fetch origin main --quiet
  BASE_REF="origin/main"
fi
BASE_REF="${BASE_REF:-origin/main}"
BASE_SHA="$(GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false rev-parse --verify "${BASE_REF}^{commit}")"
HEAD_SHA="$(GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false rev-parse HEAD)"
HEAD_SHA12="${HEAD_SHA:0:12}"
RECEIPT_DIR="$REPO_ROOT/.ship-receipts"
mkdir -p "$RECEIPT_DIR"

echo "[auto-gate-cli] HEAD=$HEAD_SHA12 base=$BASE_SHA"

echo "[auto-gate-cli] 1/4 Go vet + race tests..."
go vet ./...
go test -race -count=1 ./...

echo "[auto-gate-cli] 2/4 TS build + typecheck + plugin tests..."
bun run build
bun run typecheck
CLAUDE_UNIT_TESTS=()
for f in packages/claude-plugin/src/__tests__/*.test.ts; do
  if [ "$(basename "$f")" != "integration.test.ts" ]; then
    CLAUDE_UNIT_TESTS+=("$f")
  fi
done
bun test packages/receive-core packages/openclaw-plugin packages/openbot-plugin "${CLAUDE_UNIT_TESTS[@]}"

echo "[auto-gate-cli] 3/4 Python compile check + wire-alignment tests..."
python3 -B -m py_compile packages/hermes-plugin/*.py
if command -v pytest >/dev/null 2>&1; then
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="packages/hermes-plugin/tests${PYTHONPATH:+:$PYTHONPATH}" pytest --noconftest packages/hermes-plugin/tests/test_wire_alignment_v085.py
elif python3 -m pytest --version >/dev/null 2>&1; then
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="packages/hermes-plugin/tests${PYTHONPATH:+:$PYTHONPATH}" python3 -m pytest --noconftest packages/hermes-plugin/tests/test_wire_alignment_v085.py
else
  echo "[auto-gate-cli] WARN: pytest not installed; skipping hermes-plugin wire-alignment pytest." >&2
fi

if ! GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false diff --quiet || \
   ! GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false diff --cached --quiet; then
  echo "[auto-gate-cli] ERROR: tracked worktree became dirty during build/tests (e.g. stale dist/). Commit updated build artifacts first." >&2
  exit 1
fi

echo "[auto-gate-cli] 4/4 Automated 2-model external diff review ($BASE_SHA..$HEAD_SHA)..."
python3 - "$BASE_SHA" "$HEAD_SHA" "$HEAD_SHA12" "$RECEIPT_DIR/$HEAD_SHA12.review.json" <<'PY'
import concurrent.futures, json, os, re, subprocess, sys, urllib.request
from pathlib import Path

base_sha, head_sha, sha12, out_path = sys.argv[1], sys.argv[2], sys.argv[3], Path(sys.argv[4])
diff = subprocess.check_output(
    [
        "git", "-c", "trace2.eventtarget=false", "diff", f"{base_sha}..{head_sha}",
        "--", ".",
        ":!**/dist/**", ":!bun.lock", ":!*.lock", ":!**/*_test.go", ":!**/__tests__/**", ":!**/tests/**",
    ],
    text=True,
    errors="replace",
)
if not diff.strip():
    out_path.write_text(json.dumps({"head_sha": head_sha, "head_sha12": sha12, "base_sha": base_sha, "status": "empty_diff", "approved": False}, indent=2) + "\n")
    print("[auto-gate-cli] ERROR: empty production diff.", file=sys.stderr)
    sys.exit(2)

def load_scoped_litellm_key() -> str | None:
    env_key = (os.environ.get("LITELLM_API_KEY") or "").strip()
    if env_key:
        return env_key
    for cand in [
        "secrets/litellm.env",
        "../tokenbar-lane-w2-storage-db/secrets/litellm.env",
        "/Users/bluet/projects/tokenbar-lane-w2-storage-db/secrets/litellm.env",
        "~/.hermes/.env",
    ]:
        p = Path(cand).expanduser()
        if not p.is_file():
            continue
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            m = re.match(r"^\s*(?:export\s+)?LITELLM_API_KEY\s*=\s*['\"]?([^'\"\s#]+)['\"]?", line)
            if m and m.group(1):
                return m.group(1)
    return None

key = load_scoped_litellm_key()
if not key:
    print("[auto-gate-cli] ERROR: Scoped LITELLM_API_KEY not found. Failing closed.", file=sys.stderr)
    sys.exit(2)

MAX_CHARS = 95000
if len(diff) > MAX_CHARS:
    print(f"[auto-gate-cli] ERROR: Diff is {len(diff)} chars (> {MAX_CHARS}); review manually.", file=sys.stderr)
    sys.exit(2)

prompt = f"""Pre-push code & security review of Tokenbar CLI/Plugins diff ({base_sha}..{head_sha}).

CONTEXT & BOUNDARIES (MANDATORY):
- Early-stage live service (~67 accounts); clean breaking cutovers documented in changelog are intentional.
- Respect ownership boundaries strictly: distinguish Tokenbar CLI/Plugin responsibility (auth/credential isolation, origin pinning, untrusted framing, wire contracts, lifecycle races) vs caller freedom / external services / local developer scripts.
- Target CLEAN, ELEGANT, REAL-WORLD SOTA: flag ONLY real P0/P1 bugs, security/credential leaks, lifecycle races, or wire contract regressions — do NOT demand textbook-SOTA ceremony or over-engineering.

Start your response on the FIRST non-empty line with `[VERDICT: APPROVE]` or `[VERDICT: BLOCK]`.
For any BLOCK finding, state: (1) Ownership boundary, (2) Concrete failure/exploit path, and (3) Clean minimal fix.

```diff
{diff}
```"""

models = [
    ("opus56", "bedrock/global.anthropic.claude-opus-5-6", {"max_tokens": 4000}),
    ("astra63", "gpt-6.3-astra", {"max_tokens": 6000, "reasoning_effort": "medium"}),
]
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def run_one(tag, model, extra):
    payload = {"model": model, "messages": [{"role": "user", "content": prompt}], **extra}
    req = urllib.request.Request(
        "http://127.0.0.1:4000/v1/chat/completions",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + key},
        method="POST",
    )
    with _NO_PROXY_OPENER.open(req, timeout=240) as resp:
        body = json.loads(resp.read().decode())
    choice = (body.get("choices") or [{}])[0]
    text = (choice.get("message") or {}).get("content") or ""
    finish = choice.get("finish_reason")
    first_nonempty = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
    has_leading_approve = bool(re.match(r"^(?:\*\*)?\[VERDICT:\s*APPROVE\](?:\*\*)?$", first_nonempty, re.I))
    has_standalone_block = bool(re.search(r"^\s*(?:\*\*)?\[VERDICT:\s*BLOCK\](?:\*\*)?\s*$", text, re.I | re.M))
    blocked = (finish != "stop") or has_standalone_block or not has_leading_approve
    return {"tag": tag, "model": model, "finish_reason": finish, "blocked": blocked, "text": text}

results = []
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
    for r in ex.map(lambda m: run_one(*m), models):
        results.append(r)
        print(f"[auto-gate-cli] reviewer={r['tag']} blocked={r['blocked']}")

approved = len(results) == len(models) and all(not r["blocked"] for r in results)
out_path.write_text(json.dumps({
    "head_sha": head_sha,
    "head_sha12": sha12,
    "base_sha": base_sha,
    "approved": approved,
    "diff_chars": len(diff),
    "reviews": results,
}, ensure_ascii=False, indent=2) + "\n")
if not approved:
    print(f"[auto-gate-cli] BLOCKED by external review! Inspect {out_path}", file=sys.stderr)
    sys.exit(1)
print(f"[auto-gate-cli] External review APPROVED -> {out_path}")
PY

CURRENT_SHA="$(GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false rev-parse HEAD)"
if [ "$CURRENT_SHA" != "$HEAD_SHA" ]; then
  echo "[auto-gate-cli] ERROR: HEAD moved during verification." >&2
  exit 1
fi

if ! GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false diff --quiet || \
   ! GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false diff --cached --quiet; then
  echo "[auto-gate-cli] ERROR: tracked worktree became dirty before push." >&2
  exit 1
fi

if [ "$AUTO_PUSH" -eq 1 ]; then
  GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false fetch origin main --quiet
  LIVE_REMOTE_SHA="$(GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false rev-parse --verify origin/main^{commit})"
  if [ "$LIVE_REMOTE_SHA" != "$BASE_SHA" ]; then
    echo "[auto-gate-cli] ERROR: origin/main moved during verification." >&2
    exit 1
  fi
  GIT_TRACE2_EVENT=0 git -c trace2.eventtarget=false push origin "${HEAD_SHA}:refs/heads/main"
fi
echo "[auto-gate-cli] ALL GATES PASSED FOR $HEAD_SHA12!"
