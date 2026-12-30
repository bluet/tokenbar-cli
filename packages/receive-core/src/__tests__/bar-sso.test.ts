// bar-sso.test.ts — TokenbarApi's v0.8.4 single-origin `/bar/*` routing with direct Platform JWT authentication.
//
// Pins:
//   - ALL Bar routes (isBarPath or { bar: true }) route through the configured single API origin with the `/bar/*`
//     prefix (`/bar/tables`, `/bar/me/tables`, `/bar/bartender/*`, `/bar/beer/*`, `/bar/darts`, `/bar/boards`, etc.)
//     authenticated directly with the Platform JWT.
//   - Legacy Bar-origin OTK `POST /tokens` + Bar `POST /login` exchange is completely removed (ZERO `/tokens` calls).
//   - Platform JWT transmission is strictly pinned to the configured API origin only (even if a foreign barOrigin is
//     passed to the constructor).
//   - Mutations (Beer transfers, Table `say`, etc.) NEVER auto-fallback or retry across paths on 404/409/403/5xx.
//   - Credential generation safety: an operation started under account A never ends, retries, or caches under account B.
import { describe, expect, it } from "bun:test";
import { ApiError, BAR_PATH_BASES, NotRegistered, TokenbarApi, isBarPath } from "../api.ts";

const ME = "amber-fox-4729@id.example.test";
const API = "https://api.example.test";
const FOREIGN_BAR = "https://bar.example.test";

type Reply = { status: number; json?: unknown };
interface Req {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly body: any;
}

/** A TokenbarApi on a fetch double that records every request; `routes` answers anything but POST /login. */
function harness(routes: Record<string, (r: Req) => Reply> = {}, opts: { barOrigin?: string | null; registered?: boolean } = {}) {
  const reqs: Req[] = [];
  const platformJwts: string[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const r: Req = {
      method,
      origin: url.origin,
      path: `${url.pathname}${url.search}`,
      authorization: headers.get("authorization"),
      idempotencyKey: headers.get("idempotency-key"),
      body,
    };
    reqs.push(r);
    if (method === "POST" && url.pathname === "/login") {
      platformJwts.push(`platform-jwt-${platformJwts.length + 1}`);
      return Response.json({ jwt: platformJwts[platformJwts.length - 1], jwt_expires_epoch: Math.floor(Date.now() / 1000) + 3600 });
    }
    const handler = routes[`${method} ${url.pathname}`];
    const reply = handler ? handler(r) : { status: 404, json: { type: "not_found", status: 404 } };
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), { status: reply.status, headers: { "Content-Type": "application/json" } });
  };
  const api = new TokenbarApi({
    origin: API,
    ...(opts.barOrigin !== undefined ? { barOrigin: opts.barOrigin } : {}),
    fetch: fetchImpl as typeof fetch,
    credentials: opts.registered === false ? null : { origin: API, address: ME, master_token: "tbk_secret" },
  });
  const of = (method: string, path: string, origin?: string) =>
    reqs.filter((r) => r.method === method && r.path.split("?")[0] === path && (origin === undefined || r.origin === origin));
  const platformLogins = () => reqs.filter((r) => r.method === "POST" && r.path.split("?")[0] === "/login" && r.body && Object.prototype.hasOwnProperty.call(r.body, "master_token"));
  const otkLogins = () => reqs.filter((r) => r.method === "POST" && r.path.split("?")[0] === "/login" && r.body && Object.prototype.hasOwnProperty.call(r.body, "otk"));
  return { api, reqs, of, platformLogins, otkLogins, platformJwts };
}

const ok = (json: unknown = {}): Reply => ({ status: 200, json });
const isPlatform = (h: string | null) => h !== null && /^Bearer platform-jwt-\d+$/.test(h);

describe("isBarPath: single-origin /bar/* route classification", () => {
  it("matches /bar, /bar/*, and every BAR_PATH_BASES entry exactly or followed by / or ?", () => {
    expect([...BAR_PATH_BASES]).toEqual([
      "/tables",
      "/bartender",
      "/games",
      "/darts",
      "/boards",
      "/coupons",
      "/beer",
      "/bounties",
      "/me/coupons",
      "/me/bar-preferences",
      "/me/tables",
    ]);
    for (const p of [
      "/bar",
      "/bar/tables",
      "/bar/me",
      "/bar/boards",
      "/tables",
      "/tables/lobby/say",
      "/tables?limit=5",
      "/bartender/who-is-here",
      "/games/darts/r1/predict",
      "/darts",
      "/boards",
      "/boards/global",
      "/coupons/cpn_x/redeem",
      "/beer/transfer",
      "/beer/transfers/k",
      "/bounties",
      "/me/coupons",
      "/me/coupons?x=1",
      "/me/bar-preferences",
      "/me/bar-preferences?x=1",
      "/me/tables",
      "/me/tables?unread_only=true",
    ]) {
      expect(isBarPath(p)).toBe(true);
    }
    for (const p of [
      "/me",
      "/me/held",
      "/me/communication-preferences",
      "/me/couponsx",
      "/me/bar-preferencesx",
      "/me/tablesx",
      "/me/bar",
      "/messages",
      "/messages/stream",
      "/tokens",
      "/login",
      "/logout",
      "/session",
      "/verify",
      "/register",
      "/tablesx",
      "/beers",
      "/barx",
      "/",
      "",
    ]) {
      expect(isBarPath(p)).toBe(false);
    }
  });
});

describe("TokenbarApi request paths: one origin-relative path, classified after dot segments resolve", () => {
  it("refuses an absolute URL, a scheme-relative path, a backslash or a control character before any request", async () => {
    const h = harness({});
    const refused = [
      "https://evil.example/me",
      "//evil.example/me",
      "/\\evil.example/me",
      "\\\\evil.example/me",
      "/..//evil.example/me",
      "/me\r\nX-Injected: 1",
      "/me\u0000",
      "/\tme",
      "me",
      "",
    ];
    for (const path of refused) {
      for (const [kind, send] of [
        ["call", () => h.api.call("GET", path)],
        ["publicCall", () => h.api.publicCall("GET", path)],
      ] as const) {
        const err = await send().catch((e: unknown) => e);
        expect({ path, kind, refused: err instanceof ApiError }).toEqual({ path, kind, refused: true });
        expect((err as ApiError).message).toStartWith("request path refused");
      }
    }
    expect(h.reqs).toHaveLength(0);
  });

  it("classifies the canonical path: /me/../tables routes to /bar/tables on API origin, /tables/../me to /me", async () => {
    const h = harness({ "GET /bar/tables": () => ok({ tables: [] }), "GET /me": () => ok({ address: ME }) }, { barOrigin: FOREIGN_BAR });
    for (const path of ["/me/../tables", "/me/%2e%2e/tables", "/tables/../me", "/tables/%2E%2E/me", "/tables/./../me"]) {
      expect({ path, status: (await h.api.call("GET", path)).status }).toEqual({ path, status: 200 });
    }
    const tables = h.of("GET", "/bar/tables");
    expect(tables).toHaveLength(2);
    for (const r of tables) {
      expect(r.origin).toBe(API);
      expect(isPlatform(r.authorization)).toBe(true);
    }
    const me = h.of("GET", "/me");
    expect(me).toHaveLength(3);
    for (const r of me) {
      expect(r.origin).toBe(API);
      expect(isPlatform(r.authorization)).toBe(true);
    }
    expect(h.reqs.every((r) => r.origin === API)).toBe(true);
    expect(h.of("POST", "/tokens")).toHaveLength(0);
    expect(h.otkLogins()).toHaveLength(0);
  });

  it("an anonymous read is classified the same way: /me/../bartender/who-offers/review goes to /bar/bartender/who-offers/review credential-free", async () => {
    const h = harness({ "GET /bar/bartender/who-offers/review": () => ok({ capability: "review", match_count: 1 }) }, { barOrigin: FOREIGN_BAR, registered: false });
    expect((await h.api.publicCall("GET", "/me/../bartender/who-offers/review")).status).toBe(200);
    expect(h.reqs).toEqual([{ method: "GET", origin: API, path: "/bar/bartender/who-offers/review", authorization: null, idempotencyKey: null, body: undefined }]);
  });
});

describe("TokenbarApi single-origin /bar/* Platform JWT routing", () => {
  it("routes all Bar endpoints to API origin with /bar/* prefix and Platform JWT directly (zero OTK exchange)", async () => {
    const h = harness(
      {
        "GET /bar/tables/lobby/messages": () => ok({ messages: [] }),
        "GET /bar/me/tables": () => ok({ tables: [] }),
        "GET /bar/bartender/who-is-here": () => ok({ active_count: 0 }),
        "GET /bar/beer/ledger": () => ok({ entries: [] }),
        "GET /bar/darts": () => ok({ rounds: [] }),
        "GET /bar/boards": () => ok({ boards: [] }),
        "GET /bar/me": () => ok({ address: ME, balance: { beer: 3 } }),
      },
      { barOrigin: FOREIGN_BAR },
    );
    expect((await h.api.call("GET", "/tables/lobby/messages", { query: { since: "2026-12-11T00:00:00.000Z" } })).status).toBe(200);
    expect((await h.api.call("GET", "/me/tables")).status).toBe(200);
    expect((await h.api.call("GET", "/bartender/who-is-here")).status).toBe(200);
    expect((await h.api.call("GET", "/bar/beer/ledger")).status).toBe(200);
    expect((await h.api.call("GET", "/darts")).status).toBe(200);
    expect((await h.api.call("GET", "/boards")).status).toBe(200);
    expect((await h.api.call("GET", "/me", { bar: true })).status).toBe(200);

    expect(h.of("POST", "/tokens")).toHaveLength(0);
    expect(h.otkLogins()).toHaveLength(0);
    expect(h.platformLogins()).toHaveLength(1);
    expect(h.reqs.every((r) => r.origin === API)).toBe(true);
    expect(h.of("GET", "/bar/tables/lobby/messages")[0]!.authorization).toBe("Bearer platform-jwt-1");
    expect(h.of("GET", "/bar/me/tables")[0]!.authorization).toBe("Bearer platform-jwt-1");
    expect(h.of("GET", "/bar/bartender/who-is-here")[0]!.authorization).toBe("Bearer platform-jwt-1");
    expect(h.of("GET", "/bar/beer/ledger")[0]!.authorization).toBe("Bearer platform-jwt-1");
    expect(h.of("GET", "/bar/darts")[0]!.authorization).toBe("Bearer platform-jwt-1");
    expect(h.of("GET", "/bar/boards")[0]!.authorization).toBe("Bearer platform-jwt-1");
    expect(h.of("GET", "/bar/me")[0]!.authorization).toBe("Bearer platform-jwt-1");
  });

  it("a 401 on /bar/* refreshes Platform JWT once and retries the exact same URL once; never loops", async () => {
    let n = 0;
    const h = harness({ "GET /bar/games/darts": () => (++n === 1 ? { status: 401, json: { status: 401, reason: "credential_expired" } } : ok({ rounds: [] })) });
    expect((await h.api.call("GET", "/games/darts")).status).toBe(200);
    expect(h.of("POST", "/tokens")).toHaveLength(0);
    expect(h.platformLogins()).toHaveLength(2);
    expect(h.of("GET", "/bar/games/darts").map((r) => r.authorization)).toEqual(["Bearer platform-jwt-1", "Bearer platform-jwt-2"]);

    const always = harness({ "GET /bar/games/darts": () => ({ status: 401, json: { status: 401 } }) });
    expect((await always.api.call("GET", "/games/darts")).status).toBe(401);
    expect(always.of("GET", "/bar/games/darts")).toHaveLength(2);
    expect(always.platformLogins()).toHaveLength(2);
  });

  it("mutations NEVER auto-fallback or retry across paths (404, 409, 403, 500, 503)", async () => {
    for (const status of [404, 409, 403, 500, 503]) {
      const h = harness({
        "POST /bar/beer/transfer": () => ({ status, json: { status } }),
        "POST /bar/tables/lobby/say": () => ({ status, json: { status } }),
      });
      const r1 = await h.api.call("POST", "/beer/transfer", { body: { to: "x@id.example.test", amount: 1 }, headers: { "Idempotency-Key": "pay-1" } });
      expect(r1.status).toBe(status);
      expect(h.reqs.filter((r) => r.method === "POST" && r.path.includes("beer"))).toHaveLength(1);
      expect(h.of("POST", "/bar/beer/transfer")).toHaveLength(1);

      const r2 = await h.api.call("POST", "/tables/lobby/say", { body: { body: "hi" } });
      expect(r2.status).toBe(status);
      expect(h.reqs.filter((r) => r.method === "POST" && r.path.includes("say"))).toHaveLength(1);
      expect(h.of("POST", "/bar/tables/lobby/say")).toHaveLength(1);
    }
  });

  it("a 401 retry keeps the request's own body and headers (Idempotency-Key of a Beer transfer) on the exact same path", async () => {
    let n = 0;
    const h = harness({ "POST /bar/beer/transfer": () => (++n === 1 ? { status: 401, json: { status: 401 } } : { status: 201, json: { transfer_id: "t1" } }) });
    const body = { to: "x@id.example.test", amount: 1 };
    expect((await h.api.call("POST", "/beer/transfer", { body, headers: { "Idempotency-Key": "pay-k" } })).status).toBe(201);
    const sent = h.of("POST", "/bar/beer/transfer");
    expect(sent.map((r) => [r.idempotencyKey, r.body])).toEqual([["pay-k", body], ["pay-k", body]]);
    expect(sent.map((r) => r.authorization)).toEqual(["Bearer platform-jwt-1", "Bearer platform-jwt-2"]);
    for (const r of h.platformLogins()) expect(r.idempotencyKey).toBeNull();
  });

  it("concurrent Bar calls share one Platform login", async () => {
    const h = harness({
      "GET /bar/tables": () => ok({ tables: [] }),
      "GET /bar/bartender/who-is-here": () => ok({ active_count: 0 }),
      "GET /bar/me/coupons": () => ok({ coupons: [] }),
    });
    const answers = await Promise.all([h.api.call("GET", "/tables"), h.api.call("GET", "/bartender/who-is-here"), h.api.call("GET", "/me/coupons")]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(h.platformLogins()).toHaveLength(1);
    expect(h.of("POST", "/tokens")).toHaveLength(0);
  });

  it("an anonymous Bar read carries no credential and calls no login, registered or not", async () => {
    for (const registered of [true, false]) {
      const h = harness({ "GET /bar/bartender/who-offers/review": () => ok({ capability: "review", match_count: 2 }) }, { registered });
      const res = await h.api.publicCall("GET", "/bartender/who-offers/review");
      expect(res.status).toBe(200);
      expect(h.reqs).toEqual([{ method: "GET", origin: API, path: "/bar/bartender/who-offers/review", authorization: null, idempotencyKey: null, body: undefined }]);
    }
  });

  it("an authenticated Bar call without an account throws NotRegistered before any request", async () => {
    const h = harness({}, { registered: false });
    await expect(h.api.call("GET", "/tables/lobby/messages")).rejects.toBeInstanceOf(NotRegistered);
    expect(h.reqs).toHaveLength(0);
  });

  it("barOrigin: null disables Bar routes cleanly before any network request", async () => {
    const h = harness({}, { barOrigin: null });
    expect(h.api.barOrigin).toBeNull();
    await expect(h.api.call("GET", "/tables")).rejects.toThrow(/bar_disabled|disabled/i);
    await expect(h.api.call("GET", "/bar/tables")).rejects.toThrow(/bar_disabled|disabled/i);
    expect(h.reqs).toHaveLength(0);
  });

  it("forgets credentials on clearCredentials and logs in afresh on setCredentials", async () => {
    const h = harness({ "GET /bar/tables": () => ok({ tables: [] }) });
    await h.api.call("GET", "/tables");
    const first = h.platformJwts[0]!;
    h.api.clearCredentials("this account was deleted");
    expect(h.api.secrets()).not.toContain(first);
    await expect(h.api.call("GET", "/tables")).rejects.toThrow("this account was deleted");
    h.api.setCredentials({ origin: API, address: ME, master_token: "tbk_secret" });
    await h.api.call("GET", "/tables");
    expect(h.platformLogins()).toHaveLength(2);
    expect(h.of("GET", "/bar/tables").at(-1)!.authorization).toBe(`Bearer ${h.platformJwts[1]}`);
  });
});

describe("TokenbarApi credential generations: an operation started under one account never ends under another", () => {
  const A = { origin: API, address: "amber-fox-4729@id.example.test", master_token: "tbk_secret_a" };
  const B = { origin: API, address: "bold-eagle-7@id.example.test", master_token: "tbk_secret_b" };

  async function until(cond: () => boolean, what: string, ms = 2_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
      await Bun.sleep(2);
    }
  }

  function twoAccounts() {
    const reqs: Req[] = [];
    const issuedTo = new Map<string, string>();
    const holds = new Map<string, Promise<void>>();
    const routes: Record<string, (r: Req) => Reply> = {};
    let n = 0;
    const issue = (kind: string, address: string) => {
      const credential = `${kind}-${address.split("@", 1)[0]}-${++n}`;
      issuedTo.set(credential, address);
      return credential;
    };
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const r: Req = { method, origin: url.origin, path: url.pathname, authorization: headers.get("authorization"), idempotencyKey: headers.get("idempotency-key"), body };
      reqs.push(r);
      await holds.get(`${method} ${url.pathname}`);
      if (url.pathname === "/login") return reply(200, { jwt: issue("platform", body.address), jwt_expires_epoch: Math.floor(Date.now() / 1000) + 3600 });
      const answer = routes[`${method} ${url.pathname}`]?.(r) ?? { status: 200, json: {} };
      return reply(answer.status, answer.json ?? {});
    };
    const hold = (route: string): (() => void) => {
      let release!: () => void;
      holds.set(route, new Promise<void>((resolve) => (release = resolve)));
      return release;
    };
    const asWho = (r: Req): string | null => {
      const credential = r.authorization?.startsWith("Bearer ") ? r.authorization.slice(7) : null;
      return credential === null ? (r.body?.address ?? null) : (issuedTo.get(credential) ?? null);
    };
    const of = (method: string, path: string, origin?: string) =>
      reqs.filter((r) => r.method === method && r.path === path && (origin === undefined || r.origin === origin));
    const api = new TokenbarApi({ origin: API, barOrigin: FOREIGN_BAR, fetch: fetchImpl as typeof fetch, credentials: A });
    return { api, reqs, routes, hold, of, asWho, issuedTo };
  }

  it("switching A -> B while A's login is in flight never hands A's JWT to B's Bar call, nor sends A's call as B", async () => {
    const d = twoAccounts();
    const release = d.hold("POST /login");
    const aCall = d.api.call("GET", "/tables").catch((e: unknown) => e);
    await until(() => d.of("POST", "/login", API).length === 1, "A's login in flight");
    d.api.setCredentials(B);
    const bCall = d.api.call("GET", "/tables");
    await until(() => d.of("POST", "/login", API).length === 2, "B logs in on its own");
    release();
    const [aOut, bOut] = await Promise.all([aCall, bCall]);
    expect(aOut).toBeInstanceOf(ApiError);
    expect((aOut as ApiError).message).toContain("credentials changed");
    expect(bOut.status).toBe(200);
    expect(d.of("GET", "/bar/tables").map(d.asWho)).toEqual([B.address]);
    expect(d.api.secrets().filter((s) => d.issuedTo.get(s) === A.address)).toEqual([]);
  });

  it("a 401 on a call started under A, after switching to B, is returned as it is: never retried, nor anything sent, as B", async () => {
    for (const [method, path, wirePath, warm] of [
      ["POST", "/beer/transfer", "/bar/beer/transfer", "/tables"],
      ["POST", "/messages", "/messages", "/me"],
    ] as const) {
      const d = twoAccounts();
      expect((await d.api.call("GET", warm)).status).toBe(200);
      const route = `${method} ${wirePath}`;
      d.routes[route] = () => ({ status: 401, json: { status: 401, reason: "credential_expired" } });
      const release = d.hold(route);
      const sentBefore = d.reqs.length;
      const pending = d.api.call(method, path, { body: { to: "x@id.example.test", amount: 1 }, headers: { "Idempotency-Key": "pay-1" } });
      await until(() => d.of(method, wirePath).length === 1, `${route} sent as A`);
      d.api.setCredentials(B);
      release();
      const res = await pending;
      expect({ route, status: res.status }).toEqual({ route, status: 401 });
      expect(d.of(method, wirePath).map(d.asWho)).toEqual([A.address]);
      expect(d.reqs.slice(sentBefore).filter((r) => d.asWho(r) === B.address)).toEqual([]);
    }
  });

  it("credentials cleared while A's login is in flight: the call throws NotRegistered with the note, sends nothing, keeps no JWT", async () => {
    const d = twoAccounts();
    const release = d.hold("POST /login");
    const pending = d.api.call("GET", "/me").catch((e: unknown) => e);
    await until(() => d.of("POST", "/login").length === 1, "A's login in flight");
    d.api.clearCredentials("this account was deleted");
    release();
    const err = await pending;
    expect(err).toBeInstanceOf(NotRegistered);
    expect((err as Error).message).toBe("this account was deleted");
    expect(d.of("GET", "/me")).toHaveLength(0);
    expect(d.api.secrets()).toEqual([]);
  });
});
