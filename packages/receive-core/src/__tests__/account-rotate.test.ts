// account-rotate.test.ts — the shared master token rotation (identity-and-sso §11 "Master token rotation",
// POST /me/rotate-master-token). DB-free (a fake fetch).
//
// Pins: the current token comes from the credentials passed in and travels only in the request body; the account is
// checked locally first (no request on a mismatch); a 200 switches the API session to the new token and the fresh JWT at
// once; each refusal maps to `refused: <reason>` and leaves the session on the old token; no text, error or detail ever
// holds a token or a JWT; writeRotatedCredentials replaces the file atomically with mode 0600 and leaves no temp file.

import { afterEach, describe, expect, it } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenbarApi } from "../api.ts";
import { accountRotate, accountRotatedTail, MASTER_TOKEN_RE, rotatedNotSavedText, writeRotatedCredentials } from "../account-rotate.ts";
import { loadCredentials, saveCredentials } from "../credentials.ts";

const ME = "amber-fox-4729@id.tokenbar.me";
const ORIGIN = "https://test.tokenbar.me";
const OLD = `tbk_live_${"O".repeat(32)}`;
const NEW = `tbk_live_${"N".repeat(32)}`;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const OLD_JWT = `${b64({ alg: "EdDSA" })}.${b64({ sub: "amber-fox-4729", exp: Math.floor(Date.now() / 1000) + 3600 })}.old-signature`;
const NEW_JWT = `${b64({ alg: "EdDSA" })}.${b64({ sub: "amber-fox-4729", exp: Math.floor(Date.now() / 1000) + 3600 })}.new-signature`;
const CREDS = { origin: ORIGIN, address: ME, master_token: OLD };
const ROTATED = { address: ME, master_token: NEW, jwt: NEW_JWT, jwt_expires_at: "2026-12-14T11:00:00.000Z" };
/** Anything that looks like a master token or one of the JWTs. */
const SECRET_RE = new RegExp(`tbk_live_|${OLD_JWT.split(".")[2]}|${NEW_JWT.split(".")[2]}`);

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: any;
  readonly authorization: string | null;
}

/** A TokenbarApi over a fake fetch: POST /login answers OLD_JWT; every other request gets the next scripted reply. */
function fakeApi(...replies: Array<{ status: number; json?: unknown }>) {
  const calls: Call[] = [];
  const logins: any[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (`${method} ${url.pathname}` === "POST /login") {
      logins.push(body);
      return Response.json({ jwt: OLD_JWT });
    }
    calls.push({ method, path: url.pathname, body, authorization: new Headers(init?.headers).get("authorization") });
    const reply = replies.length > 1 ? replies.shift()! : (replies[0] ?? { status: 200, json: {} });
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), { status: reply.status, headers: { "Content-Type": "application/json" } });
  };
  return { api: new TokenbarApi({ origin: ORIGIN, fetch: fetchImpl as typeof fetch, credentials: CREDS }), calls, logins };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tb-rotate-"));
  dirs.push(d);
  return d;
}

describe("accountRotate: POST /me/rotate-master-token once, the current token only in the body", () => {
  it("200 → rotated: the new token is returned to the caller, never in the text, and the session switches to it", async () => {
    const { api, calls, logins } = fakeApi({ status: 200, json: ROTATED });
    const r = await accountRotate(api, CREDS);
    expect(calls).toEqual([{ method: "POST", path: "/me/rotate-master-token", body: { master_token: OLD }, authorization: `Bearer ${OLD_JWT}` }]);
    expect(logins).toEqual([{ address: ME, master_token: OLD }]); // the JWT the request went out with
    expect(r).toEqual({
      outcome: "rotated",
      address: ME,
      master_token: NEW,
      jwt_expires_at: "2026-12-14T11:00:00.000Z",
      text: `rotated: ${ME} has a new master token (never shown here); the old one no longer logs in. This session uses the new one now; prior JWTs are revoked immediately (revoke_sessions defaults to true).`,
    });
    expect(r.text).not.toMatch(SECRET_RE);
    // The session holds the new token and the fresh JWT, never the old token.
    expect(api.secrets()).toEqual([NEW, NEW_JWT]);
    await api.call("GET", "/me");
    expect(calls[1]!.authorization).toBe(`Bearer ${NEW_JWT}`); // the fresh JWT, no login in between
    expect(logins).toHaveLength(1);
    api.invalidateJwt();
    await api.call("GET", "/me");
    expect(logins[1]).toEqual({ address: ME, master_token: NEW }); // a renewal logs in with the new token
  });

  it("matches the account case-insensitively and keeps the file's own address form", async () => {
    const { api } = fakeApi({ status: 200, json: { ...ROTATED, address: ME.replace("@id.", "@") } });
    const r = await accountRotate(api, { ...CREDS, address: ME.toUpperCase() });
    expect(r.outcome).toBe("rotated");
    if (r.outcome === "rotated") expect(r.address).toBe(ME.toUpperCase());
  });

  it("401 / 409 / 400 → refused with the reason; the session keeps the old token and no text holds a secret", async () => {
    const cases = [
      [401, { type: "unauthorized", status: 401, reason: "login_failed" }, "unauthorized", "the master token in the credentials file was not accepted"],
      [401, { type: "unauthorized", status: 401, reason: "account_deleted" }, "account_deleted", "this account no longer exists"],
      [409, { type: "conflict", status: 409 }, "not_rotatable", "this is a platform account: its master token is set from the host's secret mount"],
      [400, { type: "validation_error", status: 400 }, "invalid_master_token", "the master token in the credentials file is malformed"],
    ] as const;
    for (const [status, json, reason, why] of cases) {
      const { api, calls } = fakeApi({ status, json });
      const r = await accountRotate(api, CREDS);
      expect(r).toEqual({ outcome: "refused", reason, status, text: `refused: ${reason} (${why}; nothing was rotated).` });
      expect(r.text).not.toMatch(SECRET_RE);
      expect(calls.every((c) => c.path === "/me/rotate-master-token" && c.body.master_token === OLD)).toBe(true);
      expect(api.secrets()[0]).toBe(OLD);
    }
  });

  it("refuses credentials for another account, or a session with none, before any request", async () => {
    const { api, calls } = fakeApi({ status: 200, json: ROTATED });
    const other = await accountRotate(api, { ...CREDS, address: "bold-eagle-7@id.tokenbar.me" });
    expect(other).toEqual({
      outcome: "refused",
      reason: "address_mismatch",
      status: 0,
      text: "refused: address_mismatch (the credentials file names another account than this session's; nothing was rotated).",
    });
    const empty = new TokenbarApi({ origin: ORIGIN, fetch: (async () => Response.json({})) as unknown as typeof fetch });
    expect((await accountRotate(empty, CREDS)).text).toBe("refused: address_mismatch (this session has no Tokenbar account; nothing was rotated).");
    expect(calls).toEqual([]);
  });

  it("a 5xx or an unreadable 200 throws a secret-free error that says the old token may no longer work", async () => {
    for (const reply of [
      { status: 502, json: { type: "bad_gateway", status: 502 } },
      { status: 200, json: { address: ME, jwt: NEW_JWT } }, // no master_token
      { status: 200, json: { ...ROTATED, master_token: "short" } }, // under 16 characters
      { status: 200, json: { ...ROTATED, master_token: `tbk live ${"x".repeat(30)}` } }, // whitespace
      { status: 200, json: { ...ROTATED, master_token: ` ${NEW}` } }, // untrimmed
      { status: 200, json: { ...ROTATED, master_token: `${NEW}\u0007` } }, // control character
      { status: 200, json: { ...ROTATED, master_token: "x".repeat(257) } }, // over 256
      { status: 200, json: { ...ROTATED, master_token: 42 } },
      { status: 200, json: { ...ROTATED, master_token: OLD } }, // unchanged: indeterminate
      { status: 200, json: { ...ROTATED, address: "bold-eagle-7@id.tokenbar.me" } }, // another account
    ]) {
      const { api } = fakeApi(reply);
      const err = (await accountRotate(api, CREDS).catch((e) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("the old master token and prior JWTs may have been revoked");
      expect(err.message).not.toMatch(SECRET_RE);
      expect(api.secrets()[0]).toBe(OLD); // nothing unreadable is ever installed
    }
  });

  it("a failed login says nothing was rotated; a request with no answer says the outcome is unknown", async () => {
    // The login is refused before the rotate request goes out: certainly no change.
    const calls: string[] = [];
    const loginRefused = new TokenbarApi({
      origin: ORIGIN,
      credentials: CREDS,
      fetch: (async (input: string | URL | Request) => {
        calls.push(new URL(String(input)).pathname);
        return Response.json({ type: "unauthorized", status: 401, reason: "login_failed" }, { status: 401 });
      }) as unknown as typeof fetch,
    });
    const refused = (await accountRotate(loginRefused, CREDS).catch((e) => e)) as Error;
    expect(refused.message).toBe(`login failed for ${ME} (HTTP 401, login_failed); nothing was rotated.`);
    expect(calls).toEqual(["/login"]);
    // The rotate request went out and no answer came back: Tokenbar may have rotated the token.
    const dropped = new TokenbarApi({
      origin: ORIGIN,
      credentials: CREDS,
      fetch: (async (input: string | URL | Request) => {
        if (new URL(String(input)).pathname === "/login") return Response.json({ jwt: OLD_JWT });
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const unknown = (await accountRotate(dropped, CREDS).catch((e) => e)) as Error;
    expect(unknown.message).toStartWith("POST /me/rotate-master-token got no answer (network error or timeout).");
    expect(unknown.message).toContain("the old master token and prior JWTs may have been revoked");
    for (const m of [refused.message, unknown.message]) expect(m).not.toMatch(SECRET_RE);
    expect(dropped.secrets()[0]).toBe(OLD);
  });

  it("MASTER_TOKEN_RE is the server's shape (core tokens.ts)", () => {
    expect(MASTER_TOKEN_RE.test(NEW)).toBe(true);
    for (const bad of ["tbk_live_short", `tbk_test_${"a".repeat(32)}`, `${NEW}x`, `tbm_${"a".repeat(32)}`]) expect(MASTER_TOKEN_RE.test(bad)).toBe(false);
  });
});

describe("accountRotate: Pass 2 hardening", () => {
  it("refuses credentials for another origin before any request, so the master token never goes to another host", async () => {
    const { api, calls, logins } = fakeApi({ status: 200, json: ROTATED });
    for (const origin of ["https://evil.example", "http://test.tokenbar.me", "https://test.tokenbar.me:8443", "not a url"]) {
      const r = await accountRotate(api, { ...CREDS, origin });
      expect(r).toEqual({
        outcome: "refused",
        reason: "origin_mismatch",
        status: 0,
        text: "refused: origin_mismatch (the credentials file names another Tokenbar origin than this session's; nothing was rotated).",
      });
    }
    expect(calls).toEqual([]);
    expect(logins).toEqual([]);
    // The same origin in another spelling (trailing slash, a path, upper case) is the same origin.
    const same = await accountRotate(api, { ...CREDS, origin: "HTTPS://Test.Tokenbar.me/" });
    expect(same.outcome).toBe("rotated");
  });

  it("401 login_failed / account_deleted on the route is returned once, never retried under a fresh login", async () => {
    for (const reason of ["login_failed", "account_deleted"] as const) {
      const { api, calls, logins } = fakeApi({ status: 401, json: { type: "unauthorized", status: 401, reason } });
      const r = await accountRotate(api, CREDS);
      expect(r.outcome).toBe("refused");
      if (r.outcome === "refused") expect(r.reason).toBe(reason === "account_deleted" ? "account_deleted" : "unauthorized");
      expect(calls).toHaveLength(1); // one POST, no double send
      expect(logins).toHaveLength(1);
    }
    // A plain 401 (an expired JWT) still gets one fresh login and one retry.
    const { api, calls, logins } = fakeApi({ status: 401, json: { type: "unauthorized", status: 401 } }, { status: 200, json: ROTATED });
    expect((await accountRotate(api, CREDS)).outcome).toBe("rotated");
    expect(calls).toHaveLength(2);
    expect(logins).toHaveLength(2);
  });

  it("a login refused with account_deleted is the account_deleted refusal, not a generic login error", async () => {
    const api = new TokenbarApi({
      origin: ORIGIN,
      credentials: CREDS,
      fetch: (async () => Response.json({ type: "unauthorized", status: 401, reason: "account_deleted" }, { status: 401 })) as unknown as typeof fetch,
    });
    expect(await accountRotate(api, CREDS)).toEqual({ outcome: "refused", reason: "account_deleted", status: 401, text: "refused: account_deleted (this account no longer exists; nothing was rotated)." });
  });

  it("never shows a transport message or a server body's text, only the status and an allowlisted reason", async () => {
    const leaky = new TokenbarApi({
      origin: ORIGIN,
      credentials: CREDS,
      fetch: (async (input: string | URL | Request) => {
        if (new URL(String(input)).pathname === "/login") return Response.json({ jwt: OLD_JWT });
        throw new TypeError(`connect ECONNREFUSED proxy.internal:3128 token=${OLD}`);
      }) as unknown as typeof fetch,
    });
    const e1 = (await accountRotate(leaky, CREDS).catch((e) => e)) as Error;
    expect(e1.message).not.toContain("proxy.internal");
    expect(e1.message).not.toMatch(SECRET_RE);
    const { api } = fakeApi({ status: 503, json: { type: "x", status: 503, reason: `evil ${OLD}`, detail: `leak ${NEW_JWT}` } });
    const e2 = (await accountRotate(api, CREDS).catch((e) => e)) as Error;
    expect(e2.message).toStartWith("POST /me/rotate-master-token failed (HTTP 503).");
    expect(e2.message).not.toMatch(SECRET_RE);
    expect(e2.message).not.toContain("leak");
    const { api: api2 } = fakeApi({ status: 503, json: { reason: "service_unavailable" } });
    expect(((await accountRotate(api2, CREDS).catch((e) => e)) as Error).message).toStartWith("POST /me/rotate-master-token failed (HTTP 503, service_unavailable).");
    const failingLogin = new TokenbarApi({
      origin: ORIGIN,
      credentials: CREDS,
      fetch: (async () => Response.json({ reason: "weird", detail: `secret ${OLD}` }, { status: 500 })) as unknown as typeof fetch,
    });
    const e3 = (await accountRotate(failingLogin, CREDS).catch((e) => e)) as Error;
    expect(e3.message).toBe(`login failed for ${ME} (HTTP 500); nothing was rotated.`);
  });

  it("keeps a 200 token whose shape drifted (not tbk_live_) and a 200 with no JWT or an empty one", async () => {
    const drifted = `tbk_v2_${"Z".repeat(40)}`;
    const { api } = fakeApi({ status: 200, json: { address: ME, master_token: drifted, jwt: "" } });
    const r = await accountRotate(api, CREDS);
    expect(r.outcome).toBe("rotated");
    if (r.outcome === "rotated") expect(r.master_token).toBe(drifted);
    expect(api.secrets()).toEqual([drifted]); // no empty JWT installed
  });

  it("accepts the 200's address in the legacy domain form of the same account", async () => {
    const { api } = fakeApi({ status: 200, json: { ...ROTATED, address: "Amber-Fox-4729@tokenbar.me" } });
    expect((await accountRotate(api, CREDS)).outcome).toBe("rotated");
  });
});

describe("writeRotatedCredentials: temp file 0600, then rename onto the file", () => {
  it("a symlinked credentials file has its target replaced in place; the link stays", () => {
    const dir = tempDir();
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    const target = join(realDir, "credentials.json");
    saveCredentials(target, CREDS);
    const link = join(dir, "credentials.json");
    symlinkSync(target, link);
    writeRotatedCredentials(link, { ...CREDS, master_token: NEW });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(loadCredentials(target)).toEqual({ ...CREDS, master_token: NEW });
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readdirSync(realDir)).toEqual(["credentials.json"]);
    expect(readdirSync(dir).sort()).toEqual(["credentials.json", "real"]);
  });

  it("writes a new file when none exists yet, mode 0600", () => {
    const dir = tempDir();
    const path = join(dir, "credentials.json");
    writeRotatedCredentials(path, { ...CREDS, master_token: NEW });
    expect(loadCredentials(path)).toEqual({ ...CREDS, master_token: NEW });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("replaces the file with {origin, address, master_token} only, mode 0600, and leaves no temp file", () => {
    const dir = tempDir();
    const path = join(dir, "credentials.json");
    saveCredentials(path, CREDS);
    writeFileSync(path, readFileSync(path), { mode: 0o644 }); // a looser mode than ours must not survive
    writeRotatedCredentials(path, { ...CREDS, master_token: NEW, extra: "never written" } as never);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ origin: ORIGIN, address: ME, master_token: NEW });
    expect(loadCredentials(path)).toEqual({ ...CREDS, master_token: NEW });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });

  it("a failed rename throws and removes its temp file; the target is left as it was", () => {
    const dir = tempDir();
    const path = join(dir, "credentials.json");
    mkdirSync(path); // a directory where the file should be: the rename fails
    writeFileSync(join(path, "keep"), "x");
    expect(() => writeRotatedCredentials(path, { ...CREDS, master_token: NEW })).toThrow();
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
    expect(readdirSync(path)).toEqual(["keep"]);
  });

  it("the tails name the file, never a token", () => {
    expect(accountRotatedTail("/s/credentials.json")).toBe("The new master token is saved in /s/credentials.json (mode 0600).");
    const unsaved = rotatedNotSavedText("/s/credentials.json", "EACCES: permission denied");
    expect(unsaved).toStartWith("The new master token could not be saved to /s/credentials.json (EACCES: permission denied)");
    expect(unsaved).toContain("Keep this process running");
    expect(unsaved).not.toMatch(SECRET_RE);
  });
});
