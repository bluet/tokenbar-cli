"""/tokenbar_update (update.py): the person's check for a newer plugin release and the one fixed update command.

Pins: registered as an object command after /tokenbar and never a model tool (TOOL_NAMES stays 14, plugin.yaml
provides_tools unchanged); refused on the tokenbar platform and in every Tokenbar chat before anything is fetched or
run; check reads the installed version from plugin.yaml and GitHub's latest release with no Tokenbar credential, and
answers up to date, update available, no release yet (404) or unreachable without raising; the fetch follows a redirect
only to an https GitHub host; apply runs exactly ``hermes plugins update tokenbar --yes`` (no --force, no shell), strips
terminal escapes, caps the output at 1500 characters, and names the manual commands when it fails; any other argument
is the usage and runs nothing. No test reaches the network or starts a process (conftest replaces FETCH and RUNNER).
"""

from __future__ import annotations

import asyncio
import re

import httpx
import pytest
import yaml

from tbtest import PEER, PLUGIN_DIR, text_mod, tools_mod

up = tools_mod.up
BANNED = re.compile(r"\b(operators?|owners?|principals?|users?|dashboards?|managers?|inbound|outbound)\b|sign in with",
                    re.IGNORECASE)
INSTALLED = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())["version"]


def _handler():
    return dict((n, h) for n, h, _, _ in tools_mod.OBJECT_COMMANDS)["tokenbar_update"]


async def run(raw: str = "", platform: str = "telegram") -> str:
    return await _handler()(raw, platform=platform)


class Fetch:
    """A recording stand-in for GitHub: answers ``answer`` (status, body) or raises it."""

    def __init__(self, answer):
        self.answer = answer
        self.calls: list[tuple[str, dict]] = []

    async def __call__(self, url, headers):
        self.calls.append((url, dict(headers)))
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer


class Runner:
    """A recording stand-in for the process runner."""

    def __init__(self, answer=(0, "Updated tokenbar 0.2.0 -> 0.3.0\n")):
        self.answer = answer
        self.calls: list[tuple[list, float]] = []

    async def __call__(self, argv, timeout):
        self.calls.append((list(argv), timeout))
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer


@pytest.fixture
def gh(monkeypatch):
    def set_answer(answer):
        f = Fetch(answer)
        monkeypatch.setattr(up, "FETCH", f)
        return f
    return set_answer


@pytest.fixture
def proc(monkeypatch):
    def set_answer(answer=(0, "Updated tokenbar\n")):
        r = Runner(answer)
        monkeypatch.setattr(up, "RUNNER", r)
        return r
    return set_answer


# ── registration: a person's command, never a model tool ─────────────────────────────────────────────

def test_registered_after_tokenbar_as_an_object_command_and_never_a_tool():
    commands, tools = [], []

    class Ctx:
        def register_command(self, name, handler, description="", args_hint=""):
            commands.append((name, handler, description, args_hint))

        def register_tool(self, **kw):
            tools.append(kw["name"])

    tools_mod.register_commands(Ctx())
    tools_mod.register_tools(Ctx())
    assert commands[-1][0] == "tokenbar_update" and commands[-1][1] is tools_mod.tokenbar_update_command
    assert 0 < len(commands[-1][2]) <= 256 and commands[-1][3] == "[check | apply]"
    assert "tokenbar_update" in tools_mod.OBJECT_COMMAND_NAMES
    assert len(tools_mod.TOOL_NAMES) == 14 and "tokenbar_update" not in tools_mod.TOOL_NAMES
    assert tools == list(tools_mod.TOOL_NAMES) and "tokenbar_update" not in tools_mod.ACTION_NAMES
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    assert "tokenbar_update" not in manifest["provides_tools"] and "/tokenbar_update" in manifest["description"]


def test_texts_are_clean_and_short():
    for t in (up.UPDATE_DESCRIPTION, up.UPDATE_USAGE, up.MANUAL_UPDATE, up.AUTO_UPDATE_NOTE, up.APPLY_FALLBACK):
        assert not BANNED.search(t), t
        assert len(t) <= 500, t
    assert "hermes plugins update tokenbar" in up.MANUAL_UPDATE and "hermes gateway restart" in up.MANUAL_UPDATE
    assert '"/tokenbar_update apply"' in up.MANUAL_UPDATE
    assert '"hermes plugins auto-update on"' in up.AUTO_UPDATE_NOTE
    assert '"hermes plugins install bluet/tokenbar-plugins/packages/hermes-plugin --enable"' in up.AUTO_UPDATE_NOTE


# ── where it runs ────────────────────────────────────────────────────────────────────────────────────

async def test_refused_on_the_tokenbar_platform_and_in_every_tokenbar_chat(gh, proc, monkeypatch):
    f, r = gh((200, {"tag_name": "v9.9.9"})), proc()
    for raw in ("", "check", "apply", "nonsense"):
        assert await run(raw, platform="tokenbar") == tools_mod.COMMAND_NOT_HERE
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    for chat in (PEER, text_mod.NOTICES_CHAT_ID, text_mod.request_chat_id(PEER), text_mod.work_chat_id(PEER)):
        monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
        for raw in ("", "check", "apply"):
            assert await run(raw, platform="") == tools_mod.COMMAND_NOT_HERE, (chat, raw)
    assert f.calls == [] and r.calls == []


async def test_works_with_no_account_configured(gh, proc):
    gh((200, {"tag_name": f"v{INSTALLED}"}))
    out = await run("")  # no TOKENBAR_CREDENTIALS, no credentials file: the plugin, not an account
    assert out.startswith(f"Tokenbar plugin for Hermes: installed {INSTALLED}; latest release: {INSTALLED}")


# ── semver ───────────────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("text, want", [
    ("v0.2.0", (0, 2, 0)), ("0.2.0", (0, 2, 0)), ("v10.20.30", (10, 20, 30)), (" v1.0.0 ", (1, 0, 0)),
    ("v0.2", None), ("0.2.0-rc.1", None), ("0.2.0+build", None), ("V0.2.0", None), ("vv0.2.0", None), ("", None),
    (None, None), (7, None), ("x.y.z", None),
])
def test_parse_semver(text, want):
    assert up.parse_semver(text) == want


def test_versions_compare_numerically():
    assert up.parse_semver("v0.10.0") > up.parse_semver("v0.9.9")
    assert up.parse_semver("1.0.0") > up.parse_semver("0.99.99")
    assert up.parse_semver("v0.2.0") == up.parse_semver("0.2.0")


def test_installed_version_reads_plugin_yaml_and_falls_back(tmp_path):
    assert up.installed_version() == INSTALLED
    assert re.fullmatch(r"\d+\.\d+\.\d+", INSTALLED) is not None
    assert up.installed_version(tmp_path) == up.FALLBACK_VERSION  # no plugin.yaml
    (tmp_path / "plugin.yaml").write_text("name: tokenbar\nversion: '1.4.2'  # pinned\n")
    assert up.installed_version(tmp_path) == "1.4.2"
    (tmp_path / "plugin.yaml").write_text("name: tokenbar\nversion: latest\n")
    assert up.installed_version(tmp_path) == up.FALLBACK_VERSION


# ── check ────────────────────────────────────────────────────────────────────────────────────────────

async def test_check_asks_github_with_no_tokenbar_credential(gh, proc, monkeypatch, tmp_path):
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(tmp_path / "credentials.json"))
    f, r = gh((200, {"tag_name": f"v{INSTALLED}"})), proc()
    for raw in ("", "check", "  CHECK "):
        await run(raw)
    assert r.calls == [] and len(f.calls) == 3
    url, headers = f.calls[0]
    assert url == "https://api.github.com/repos/bluet/tokenbar-plugins/releases/latest"
    assert headers == {"Accept": "application/vnd.github+json", "User-Agent": f"tokenbar-hermes-plugin/{INSTALLED}"}


async def test_check_up_to_date(gh):
    gh((200, {"tag_name": f"v{INSTALLED}", "name": "ignored"}))
    out = await run("check")
    assert f"installed {INSTALLED}; latest release: {INSTALLED}\nUp to date." in out
    assert up.MANUAL_UPDATE in out and up.AUTO_UPDATE_NOTE in out


async def test_check_update_available(gh):
    gh((200, {"tag_name": "v0.10.0"}))
    out = await run("")
    assert f"latest release: 0.10.0\nAn update is available: {INSTALLED} -> 0.10.0." in out
    assert '"hermes plugins update tokenbar"' in out and '"hermes gateway restart"' in out
    assert '"/tokenbar_update apply"' in out and "auto-update is off by default" in out


async def test_check_installed_newer_than_latest(gh):
    gh((200, {"tag_name": "0.1.9"}))
    assert "The installed version is newer than the latest release." in await run("")


@pytest.mark.parametrize("answer, line", [
    ((404, {"message": "Not Found"}), "latest release: none published yet (bluet/tokenbar-plugins has no GitHub release)."),
    ((403, {"message": "rate limited"}), "latest release: unknown (GitHub answered HTTP 403)."),
    ((200, {"tag_name": "nightly"}), "latest release: unknown (its tag 'nightly' is not a plain x.y.z version)."),
    ((200, None), "latest release: unknown (its tag 'none' is not a plain x.y.z version)."),
    (httpx.ConnectError("no route"), "latest release: unknown (could not reach GitHub: ConnectError)."),
    (OSError("offline"), "latest release: unknown (could not reach GitHub: OSError)."),
    (asyncio.TimeoutError(), "latest release: unknown (GitHub did not answer within 5 s; offline?)."),
    (up.UpdateCheckError("refused to contact evil.example (only https github.com and api.github.com)"),
     "latest release: unknown (refused to contact evil.example (only https github.com and api.github.com))."),
])
async def test_check_degrades_to_a_plain_line(gh, proc, answer, line):
    r = proc()
    gh(answer)
    out = await run("check")
    assert out.startswith(f"Tokenbar plugin for Hermes: installed {INSTALLED}; {line}\n"), out
    assert "Whether an update is available is unknown; try again later." in out and up.MANUAL_UPDATE in out
    assert r.calls == []


# ── the fetch itself (httpx.MockTransport: no socket) ────────────────────────────────────────────────

async def test_fetch_sends_only_the_given_headers_and_parses_json():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"tag_name": "v0.3.0"})

    status, body = await up.github_fetch(up.RELEASES_URL, {"Accept": "application/vnd.github+json"},
                                         transport=httpx.MockTransport(handler))
    assert (status, body) == (200, {"tag_name": "v0.3.0"})
    assert "authorization" not in seen[0].headers and "cookie" not in seen[0].headers


async def test_fetch_follows_a_redirect_only_to_an_https_github_host():
    hops = []

    def handler(request: httpx.Request) -> httpx.Response:
        hops.append(str(request.url))
        if request.url.path.endswith("/latest"):
            return httpx.Response(302, headers={"location": "https://api.github.com/repositories/1/releases/latest2"})
        return httpx.Response(200, json={"tag_name": "v0.3.0"})

    assert (await up.github_fetch(up.RELEASES_URL, {}, transport=httpx.MockTransport(handler)))[1] == {"tag_name": "v0.3.0"}
    assert len(hops) == 2

    for location in ("https://evil.example/x", "http://api.github.com/x", "https://api.github.com:8443/x",
                     "https://github.com.evil.example/x"):
        hops.clear()

        def away(request: httpx.Request, location=location) -> httpx.Response:
            hops.append(str(request.url))
            return httpx.Response(301, headers={"location": location})

        with pytest.raises(up.UpdateCheckError):
            await up.github_fetch(up.RELEASES_URL, {}, transport=httpx.MockTransport(away))
        assert hops == [up.RELEASES_URL], location  # the foreign host is never contacted


async def test_fetch_stops_after_too_many_redirects():
    def loop(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": up.RELEASES_URL})

    with pytest.raises(up.UpdateCheckError, match="too many redirects"):
        await up.github_fetch(up.RELEASES_URL, {}, transport=httpx.MockTransport(loop))


async def test_fetch_refuses_a_non_https_start():
    with pytest.raises(up.UpdateCheckError):
        await up.github_fetch("http://api.github.com/repos/x", {}, transport=httpx.MockTransport(lambda r: httpx.Response(200)))


# ── apply ────────────────────────────────────────────────────────────────────────────────────────────

async def test_apply_runs_exactly_the_fixed_argv_without_force(gh, proc):
    f, r = gh((200, {"tag_name": "v9.9.9"})), proc((0, "\x1b[32mUpdated\x1b[0m tokenbar 0.2.0 -> 0.3.0\r\n"))
    out = await run(" Apply ")
    assert r.calls == [(["hermes", "plugins", "update", "tokenbar"], 60.0)] and f.calls == []
    assert "--force" not in r.calls[0][0] and "--yes" not in r.calls[0][0] and up.APPLY_ARGV == ("hermes", "plugins", "update", "tokenbar")
    assert out.startswith('Tokenbar: "hermes plugins update tokenbar" finished (exit 0). Run "hermes gateway '
                          'restart" to load the updated code')
    assert out.endswith("Output:\nUpdated tokenbar 0.2.0 -> 0.3.0") and "\x1b" not in out


async def test_apply_failure_names_the_manual_commands(proc):
    proc((1, "Security scan verdict: caution. Refusing without --force.\n"))
    out = await run("apply")
    assert out.startswith('Tokenbar: "hermes plugins update tokenbar" failed (exit 1).')
    assert '"hermes plugins update tokenbar"' in out and '"hermes plugins install bluet/tokenbar-plugins/packages/hermes-plugin --enable"' in out
    assert out.endswith("Output:\nSecurity scan verdict: caution. Refusing without --force.")


@pytest.mark.parametrize("error, start", [
    (FileNotFoundError("hermes"), 'Tokenbar: the "hermes" command was not found on this gateway\'s PATH; nothing changed.'),
    (asyncio.TimeoutError(), 'Tokenbar: "hermes plugins update tokenbar" did not finish within 60 s and was stopped.'),
    (PermissionError("denied"), 'Tokenbar: "hermes plugins update tokenbar" could not start (PermissionError)'),
])
async def test_apply_missing_binary_timeout_or_start_failure(proc, error, start):
    proc(error)
    out = await run("apply")
    assert out.startswith(start) and up.APPLY_FALLBACK in out


async def test_apply_output_is_sanitized_and_capped(proc):
    noisy = "\x1b]0;title\x07" + "\x1b[1;31m" + "x" * 5000 + "\x1b[0m\x00\x07 verdict: ok"
    proc((0, noisy))
    out = await run("apply")
    captured = out.split("Output:\n", 1)[1]
    assert len(captured) <= up.OUTPUT_CAP and captured.startswith("...") and captured.endswith("verdict: ok")
    assert not re.search(r"[\x00-\x08\x0b-\x1f\x7f]", captured)


def test_sanitize_output():
    assert up.sanitize_output("\x1b[2K\x1b[1Gdone\r\n") == "done"
    assert up.sanitize_output("a\x1b(Bb\x9b31mc") == "abc"
    assert up.sanitize_output(None) == ""
    assert len(up.sanitize_output("y" * 4000)) == up.OUTPUT_CAP


async def test_one_apply_at_a_time(monkeypatch):
    release = asyncio.Event()
    calls = []

    async def slow(argv, timeout):
        calls.append(argv)
        await release.wait()
        return 0, ""

    monkeypatch.setattr(up, "RUNNER", slow)
    first = asyncio.create_task(run("apply"))
    await asyncio.sleep(0)
    assert await run("apply") == "Tokenbar: an update is already running on this gateway; wait for its answer."
    release.set()
    assert (await first).startswith('Tokenbar: "hermes plugins update tokenbar" finished (exit 0).')
    assert len(calls) == 1


def test_allowed_rejects_userinfo_and_bad_port():
    assert up._allowed("https://api.github.com/repos/bluet/tokenbar-plugins/releases/latest")
    assert not up._allowed("https://user@api.github.com/repos/bluet/tokenbar-plugins/releases/latest")
    assert not up._allowed("https://user:pass@github.com/x")
    assert not up._allowed("https://api.github.com:badport/x")
    assert not up._allowed("https://api.github.com:8443/x")


def test_run_argv_uses_exec_never_a_shell(monkeypatch):
    seen = {}

    class P:
        returncode = 0

        async def communicate(self):
            return b"ok", None

    async def fake_exec(*argv, **kw):
        seen["argv"], seen["kw"] = argv, kw
        return P()

    async def no_shell(*a, **k):
        raise AssertionError("a shell was used")

    monkeypatch.setattr(up.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(up.asyncio, "create_subprocess_shell", no_shell)
    assert asyncio.run(up.run_argv(list(up.APPLY_ARGV), 60)) == (0, "ok")
    assert seen["argv"] == up.APPLY_ARGV and "shell" not in seen["kw"]


# ── anything else ────────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("raw", ["apply --force", "check now", "update", "install", "apply; rm -rf ~", "--yes", "help"])
async def test_any_other_argument_is_the_usage_and_runs_nothing(gh, proc, raw):
    f, r = gh((200, {"tag_name": "v9.9.9"})), proc()
    assert await run(raw) == up.UPDATE_USAGE
    assert f.calls == [] and r.calls == []
