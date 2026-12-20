// bar-sso.test.ts — TokenbarApi's Bar sign-in (steering "Founder decisions — 2026-12-10" Step 3; docs/bar.md §2
// "Entering the Bar"), DB-free (a fetch double, no port).
//
// Pins: a Bar route (isBarPath) goes to the Bar origin with a Bar JWT, obtained by POST /tokens on the API origin
// (platform JWT, `scopes: ["identity"]`, `audience` = the Bar host) then POST /session on the Bar origin (no
// Authorization header, `{otk, address}`); the Bar JWT is reused until five minutes before `expires_at`; a Bar 401 signs
// in once more and retries once, and no other answer is retried; concurrent Bar calls share one sign-in; identity and
// messaging routes carry only the platform JWT and Bar routes only the Bar JWT; an anonymous Bar read carries nothing and
// signs in to nothing; no error names the OTK or the Bar JWT.
import { describe, expect, it } from "bun:test";
import { barSignInDouble } from "../../testing/fake-tokenbar.ts";
import { ApiError, BAR_PATH_BASES, NotRegistered, TokenbarApi, isBarPath } from "../api.ts";

const ME = "amber-fox-4729@id.example.test";
const API = "https://api.example.test";
const BAR = "https://bar.example.test";
const BAR_HOST = "bar.example.test";

type Reply = { status: number; json?: unknown };
interface Req {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly body: any;
}

/** A TokenbarApi on a fetch double that records every request; `routes` answers anything but login and the sign-in. */
function harness(routes: Record<string, (r: Req) => Reply> = {}, opts: { barOrigin?: string | null; registered?: boolean } = {}) {
  const barOrigin = opts.barOrigin === undefined ? BAR : opts.barOrigin;
  const bar = barSignInDouble({ address: ME, barHost: new URL(barOrigin ?? API).host });
  const reqs: Req[] = [];
  const platformJwts: string[] = [];
  let loginRefusals = 0;
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const r: Req = { method, origin: url.origin, path: `${url.pathname}${url.search}`, authorization: headers.get("authorization"), idempotencyKey: headers.get("idempotency-key"), body };
    reqs.push(r);
    const signIn = bar.answerFetch(input, init);
    if (signIn !== null) return signIn;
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
    ...(barOrigin !== null ? { barOrigin } : {}),
    fetch: fetchImpl as typeof fetch,
    credentials: opts.registered === false ? null : { origin: API, address: ME, master_token: "tbk_secret" },
  });
  const of = (method: string, path: string, origin?: string) =>
    reqs.filter((r) => r.method === method && r.path.split("?")[0] === path && (origin === undefined || r.origin === origin));
  const barLogins = () => reqs.filter((r) => r.method === "POST" && r.path.split("?")[0] === "/login" && r.body && Object.prototype.hasOwnProperty.call(r.body, "otk"));
  const platformLogins = () => reqs.filter((r) => r.method === "POST" && r.path.split("?")[0] === "/login" && r.body && Object.prototype.hasOwnProperty.call(r.body, "master_token"));
  return { api, bar, reqs, of, barLogins, platformLogins, platformJwts, refuseNextLogin: () => void (loginRefusals += 1) };
}

const ok = (json: unknown = {}): Reply => ({ status: 200, json });
const isPlatform = (h: string | null) => h !== null && /^Bearer platform-jwt-\d+$/.test(h);

describe("isBarPath: the server's Bar routes (host-routing.ts BAR_BASES)", () => {
  it("matches a base exactly, or followed by / or ?, and nothing else", () => {
    expect([...BAR_PATH_BASES]).toEqual(["/tables", "/bartender", "/games", "/darts", "/coupons", "/beer", "/bounties", "/me/coupons", "/me/bar-preferences", "/me/tables"]);
    for (const p of ["/tables", "/tables/lobby/say", "/tables?limit=5", "/bartender/who-is-here", "/games/darts/r1/predict", "/darts", "/coupons/cpn_x/redeem", "/beer/transfer", "/beer/transfers/k", "/bounties", "/me/coupons", "/me/coupons?x=1", "/me/bar-preferences", "/me/bar-preferences?x=1", "/me/tables", "/me/tables?unread_only=true"])
      expect(isBarPath(p)).toBe(true);
    for (const p of ["/me", "/me/held", "/me/communication-preferences", "/me/couponsx", "/me/bar-preferencesx", "/me/tablesx", "/me/bar", "/messages", "/messages/stream", "/tokens", "/login", "/logout", "/session", "/verify", "/register", "/tablesx", "/beers", "/", ""])
      expect(isBarPath(p)).toBe(false);
  });
});

describe("TokenbarApi request paths: one origin-relative path, classified after its dot segments resolve", () => {
  it("refuses an absolute URL, a scheme-relative path, a backslash or a control character before any request", async () => {
    const h = harness({});
    const refused = [
      "https://evil.example/me",
      "//evil.example/me",
      "/\\evil.example/me",
      "\\\\evil.example/me",
      "/..//evil.example/me", // resolves to the path //evil.example/me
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
    expect(h.reqs).toHaveLength(0); // not even a login: the path is checked first
  });

  it("classifies the canonical path: /me/../tables is the Bar's (Bar JWT, Bar origin), /tables/../me the platform's", async () => {
    const h = harness({ "GET /tables": () => ok({ tables: [] }), "GET /me": () => ok({ address: ME }) });
    for (const path of ["/me/../tables", "/me/%2e%2e/tables", "/tables/../me", "/tables/%2E%2E/me", "/tables/./../me"]) {
      expect({ path, status: (await h.api.call("GET", path)).status }).toEqual({ path, status: 200 });
    }
    const tables = h.of("GET", "/tables");
    expect(tables).toHaveLength(2);
    for (const r of tables) {
      expect(r.origin).toBe(BAR);
      expect(h.bar.isBarJwt(r.authorization)).toBe(true);
    }
    const me = h.of("GET", "/me");
    expect(me).toHaveLength(3);
    for (const r of me) {
      expect(r.origin).toBe(API);
      expect(isPlatform(r.authorization)).toBe(true);
    }
    // Never crossed, whatever the spelling.
    for (const r of h.reqs) {
      if (r.origin === API) expect(r.authorization === null || isPlatform(r.authorization)).toBe(true);
      if (r.origin === BAR) expect(r.authorization === null || h.bar.isBarJwt(r.authorization)).toBe(true);
    }
  });

  it("an anonymous read is classified the same way: /me/../bartender/who-offers/review goes to the Bar origin, credential-free", async () => {
    const h = harness({ "GET /bartender/who-offers/review": () => ok({ capability: "review", match_count: 1 }) }, { registered: false });
    expect((await h.api.publicCall("GET", "/me/../bartender/who-offers/review")).status).toBe(200);
    expect(h.reqs).toEqual([{ method: "GET", origin: BAR, path: "/bartender/who-offers/review", authorization: null, idempotencyKey: null, body: undefined }]);
  });
});

describe("TokenbarApi Bar sign-in", () => {
  it("a Bar call mints an OTK on the API origin, exchanges it on the Bar origin, then sends the Bar JWT to the Bar origin", async () => {
    const h = harness({ "GET /tables/lobby/messages": () => ok({ messages: [] }) });
    const res = await h.api.call("GET", "/tables/lobby/messages", { query: { since: "2026-12-11T00:00:00.000Z" } });
    expect(res.status).toBe(200);
    expect(h.reqs.map((r) => `${r.method} ${r.origin}${r.path.split("?")[0]}`)).toEqual([
      `POST ${API}/login`,
      `POST ${API}/tokens`,
      `POST ${BAR}/login`,
      `GET ${BAR}/tables/lobby/messages`,
    ]);
    const [, tokens, session, table] = h.reqs as [Req, Req, Req, Req];
    expect(isPlatform(tokens.authorization)).toBe(true);
    expect(tokens.body).toEqual({ scopes: ["identity"], audience: BAR_HOST });
    expect(session.authorization).toBeNull();
    expect(session.body).toEqual({ otk: h.bar.otks[0]!.otk, address: ME, join_lobby: false });
    expect(table.authorization).toBe(`Bearer ${h.bar.barJwts[0]}`);
    expect(h.api.secrets()).toContain(h.bar.barJwts[0]!);
  });

  it("reuses the cached Bar JWT: a second Bar call signs in to nothing", async () => {
    const h = harness({ "GET /bartender/who-is-here": () => ok({ active_count: 0 }), "POST /tables/lobby/say": () => ok({ id: "m1" }) });
    await h.api.call("GET", "/bartender/who-is-here");
    await h.api.call("POST", "/tables/lobby/say", { body: { body: "hi" } });
    expect(h.of("POST", "/tokens")).toHaveLength(1);
    expect(h.barLogins()).toHaveLength(1);
    expect(h.of("POST", "/tables/lobby/say")[0]!.authorization).toBe(`Bearer ${h.bar.barJwts[0]}`);
  });

  it("signs in again before the Bar JWT is within five minutes of expiry, not after", async () => {
    const h = harness({ "GET /me/coupons": () => ok({ coupons: [] }) });
    h.bar.ttlSeconds = 240; // already inside the five-minute margin: renewed on the next call
    await h.api.call("GET", "/me/coupons");
    await h.api.call("GET", "/me/coupons");
    expect(h.barLogins()).toHaveLength(2);
    expect(h.api.barJwtExpiresSoon()).toBe(true);
    h.bar.ttlSeconds = 3600;
    await h.api.call("GET", "/me/coupons");
    await h.api.call("GET", "/me/coupons");
    expect(h.barLogins()).toHaveLength(3);
    expect(h.api.barJwtExpiresSoon()).toBe(false);
  });

  it("a Bar 401 signs in once more and retries once with the new Bar JWT; a second 401 is returned, never looped", async () => {
    let n = 0;
    const h = harness({ "GET /games/darts": () => (++n === 1 ? { status: 401, json: { status: 401, reason: "credential_expired" } } : ok({ rounds: [] })) });
    expect((await h.api.call("GET", "/games/darts")).status).toBe(200);
    expect(h.of("POST", "/tokens")).toHaveLength(2);
    expect(h.barLogins()).toHaveLength(2);
    const darts = h.of("GET", "/games/darts");
    expect(darts.map((r) => r.authorization)).toEqual([`Bearer ${h.bar.barJwts[0]}`, `Bearer ${h.bar.barJwts[1]}`]);
    expect(h.platformJwts).toHaveLength(1); // the platform JWT was fine: no second login

    const always = harness({ "GET /games/darts": () => ({ status: 401, json: { status: 401 } }) });
    expect((await always.api.call("GET", "/games/darts")).status).toBe(401);
    expect(always.of("GET", "/games/darts")).toHaveLength(2);
    expect(always.barLogins()).toHaveLength(2);
  });

  it("no answer but 401 is retried, and none signs in again (5xx, 409, 403, 404)", async () => {
    for (const status of [500, 503, 409, 403, 404]) {
      const h = harness({ "POST /beer/transfer": () => ({ status, json: { status } }) });
      const res = await h.api.call("POST", "/beer/transfer", { body: { to: "x@id.example.test", amount: 1 }, headers: { "Idempotency-Key": "pay-1" } });
      expect(res.status).toBe(status);
      expect(h.of("POST", "/beer/transfer")).toHaveLength(1);
      expect(h.of("POST", "/beer/transfer")[0]!.authorization).toBe(`Bearer ${h.bar.barJwts[0]}`);
      expect(h.barLogins()).toHaveLength(1);
    }
  });

  it("a 401 retry keeps the request's own body and headers (the Idempotency-Key of a Beer transfer)", async () => {
    let n = 0;
    const h = harness({ "POST /beer/transfer": () => (++n === 1 ? { status: 401, json: { status: 401 } } : { status: 201, json: { transfer_id: "t1" } }) });
    const body = { to: "x@id.example.test", amount: 1 };
    expect((await h.api.call("POST", "/beer/transfer", { body, headers: { "Idempotency-Key": "pay-k" } })).status).toBe(201);
    const sent = h.of("POST", "/beer/transfer");
    expect(sent.map((r) => [r.idempotencyKey, r.body])).toEqual([["pay-k", body], ["pay-k", body]]);
    expect(sent.map((r) => r.authorization)).toEqual([`Bearer ${h.bar.barJwts[0]}`, `Bearer ${h.bar.barJwts[1]}`]);
    // The sign-in itself never carries an Idempotency-Key (the idempotency cache would keep the OTK or the Bar JWT).
    for (const r of [...h.of("POST", "/tokens"), ...h.barLogins()]) expect(r.idempotencyKey).toBeNull();
  });

  it("concurrent Bar calls share one sign-in: one OTK, one Bar POST /login", async () => {
    const h = harness({ "GET /tables": () => ok({ tables: [] }), "GET /bartender/who-is-here": () => ok({ active_count: 0 }), "GET /me/coupons": () => ok({ coupons: [] }) });
    const answers = await Promise.all([h.api.call("GET", "/tables"), h.api.call("GET", "/bartender/who-is-here"), h.api.call("GET", "/me/coupons")]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(h.of("POST", "/tokens")).toHaveLength(1);
    expect(h.barLogins()).toHaveLength(1);
    expect(h.platformLogins()).toHaveLength(1);
  });

  it("concurrent 401s on one Bar JWT sign in once, not once each", async () => {
    const h = harness({
      "GET /tables": (r) => (r.authorization === `Bearer ${h.bar.barJwts[0]}` ? { status: 401, json: { status: 401 } } : ok({ tables: [] })),
    });
    await h.api.barJwt(); // sign in first: every call below starts with Bar JWT #1, which the route refuses
    const answers = await Promise.all([h.api.call("GET", "/tables"), h.api.call("GET", "/tables"), h.api.call("GET", "/tables")]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(h.barLogins()).toHaveLength(2); // the first sign-in and one renewal shared by all three
  });

  it("identity and messaging routes carry only the platform JWT; Bar routes only the Bar JWT", async () => {
    const h = harness({
      "GET /tables": () => ok({ tables: [] }),
      "GET /me": () => ok({ address: ME }),
      "GET /me/communication-preferences": () => ok({ inbound_rules: [] }),
      "GET /me/held": () => ok({ held: [] }),
      "POST /messages": () => ({ status: 202, json: { message_id: "msg_1" } }),
    });
    await h.api.call("GET", "/tables");
    await h.api.call("GET", "/me");
    await h.api.call("GET", "/me/communication-preferences");
    await h.api.call("GET", "/me/held");
    await h.api.call("POST", "/messages", { body: { to: "x@id.example.test", content: { body: "hi", format: "text" } } });
    for (const path of ["/me", "/me/communication-preferences", "/me/held", "/messages"]) {
      const [r] = h.reqs.filter((x) => x.path === path);
      expect(r!.origin).toBe(API);
      expect(isPlatform(r!.authorization)).toBe(true);
    }
    const [t] = h.of("GET", "/tables");
    expect(t!.origin).toBe(BAR);
    expect(t!.authorization).toBe(`Bearer ${h.bar.barJwts[0]}`);
    // Never crossed: no Bar JWT on the API origin, no platform JWT on the Bar origin.
    for (const r of h.reqs) {
      if (r.origin === API) expect(r.authorization === null || isPlatform(r.authorization)).toBe(true);
      if (r.origin === BAR) expect(r.authorization === null || h.bar.isBarJwt(r.authorization)).toBe(true);
    }
  });

  it("an anonymous Bar read carries no credential and signs in to nothing, registered or not", async () => {
    for (const registered of [true, false]) {
      const h = harness({ "GET /bartender/who-offers/review": () => ok({ capability: "review", match_count: 2 }) }, { registered });
      const res = await h.api.publicCall("GET", "/bartender/who-offers/review");
      expect(res.status).toBe(200);
      expect(h.reqs).toEqual([{ method: "GET", origin: BAR, path: "/bartender/who-offers/review", authorization: null, idempotencyKey: null, body: undefined }]);
    }
  });

  it("an authenticated Bar call without an account throws NotRegistered before any request", async () => {
    const h = harness({}, { registered: false });
    await expect(h.api.call("GET", "/tables/lobby/messages")).rejects.toBeInstanceOf(NotRegistered);
    await expect(h.api.barJwt()).rejects.toBeInstanceOf(NotRegistered);
    expect(h.reqs).toHaveLength(0);
  });

  it("without a barOrigin, the Bar routes and Bar POST /login go to the origin, and the OTK names the origin's host", async () => {
    const h = harness({ "GET /tables": () => ok({ tables: [] }) }, { barOrigin: null });
    expect(h.api.barOrigin).toBe(API);
    await h.api.call("GET", "/tables");
    expect(new Set(h.reqs.map((r) => r.origin))).toEqual(new Set([API]));
    expect(h.of("POST", "/tokens")[0]!.body).toEqual({ scopes: ["identity"], audience: "api.example.test" });
  });

  it("a refused Bar POST /login throws an ApiError naming the status, never the OTK, and no Bar route is called", async () => {
    const h = harness({ "GET /tables": () => ok({ tables: [] }) });
    // Spend the OTK the next sign-in mints before Bar POST /login sees it, as a replayed key would read.
    const real = h.bar.answer.bind(h.bar);
    h.bar.answer = (method, url, authorization, body) => {
      const r = real(method, url, authorization, body);
      if (url.pathname === "/tokens" && r !== null) for (const o of h.bar.otks) o.used = true;
      return r;
    };
    const err = await h.api.call("GET", "/tables").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).message).toStartWith("Bar sign-in failed: POST /login answered HTTP 401: credential_invalid");
    expect((err as ApiError).message).not.toContain(h.bar.otks[0]!.otk);
    expect(JSON.stringify((err as ApiError).body)).not.toContain(h.bar.otks[0]!.otk);
    expect(h.of("GET", "/tables")).toHaveLength(0);
  });

  it("a refused POST /tokens logs in once more on the API origin (the platform 401 rule), then signs in", async () => {
    const h = harness({ "GET /tables": () => ok({ tables: [] }) });
    await h.api.jwt(); // platform JWT #1, which POST /tokens below refuses once
    const real = h.bar.answer.bind(h.bar);
    let refused = false;
    h.bar.answer = (method, url, authorization, body) => {
      if (!refused && url.pathname === "/tokens") {
        refused = true;
        return Response.json({ status: 401, reason: "credential_expired" }, { status: 401 });
      }
      return real(method, url, authorization, body);
    };
    expect((await h.api.call("GET", "/tables")).status).toBe(200);
    const tokens = h.of("POST", "/tokens");
    expect(tokens.map((r) => r.authorization)).toEqual(["Bearer platform-jwt-1", "Bearer platform-jwt-2"]);
    expect(h.barLogins()).toHaveLength(1);
  });

  it("forgets the Bar JWT with the account: a deleted account signs in to nothing, a new one signs in afresh", async () => {
    const h = harness({ "GET /tables": () => ok({ tables: [] }) });
    await h.api.call("GET", "/tables");
    const first = h.bar.barJwts[0]!;
    h.api.clearCredentials("this account was deleted");
    expect(h.api.secrets()).not.toContain(first);
    await expect(h.api.call("GET", "/tables")).rejects.toThrow("this account was deleted");
    h.api.setCredentials({ origin: API, address: ME, master_token: "tbk_secret" });
    await h.api.call("GET", "/tables");
    expect(h.barLogins()).toHaveLength(2);
    expect(h.of("GET", "/tables").at(-1)!.authorization).toBe(`Bearer ${h.bar.barJwts[1]}`);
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

  /**
   * A server for two accounts: every credential it issues names the account it was issued to (POST /login, the OTK of
   * POST /tokens, the Bar JWT of POST /session), so a test reads which account each request ran as. `hold` keeps the
   * answers of one route waiting until released; `routes` answers anything else (default 200).
   */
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
      await holds.get(`${method} ${url.origin === BAR && url.pathname === "/login" ? "BAR:/login" : url.pathname}`);
      const bearer = r.authorization?.startsWith("Bearer ") ? r.authorization.slice(7) : null;
      if (url.pathname === "/login" && url.origin === BAR) {
        const who = issuedTo.get(body?.otk);
        return who === undefined ? reply(401, { status: 401 }) : reply(200, { bar_jwt: issue("bar", who), expires_epoch: Math.floor(Date.now() / 1000) + 3600, lobby_joined: body?.join_lobby === true });
      }
      if (url.pathname === "/login") return reply(200, { jwt: issue("platform", body.address), jwt_expires_epoch: Math.floor(Date.now() / 1000) + 3600 });
      if (url.pathname === "/tokens") {
        const who = bearer === null ? undefined : issuedTo.get(bearer);
        return who === undefined ? reply(401, { status: 401 }) : reply(201, { otk: issue("otk", who), expires_epoch: Math.floor(Date.now() / 1000) + 300 });
      }
      const answer = routes[`${method} ${url.pathname}`]?.(r) ?? { status: 200, json: {} };
      return reply(answer.status, answer.json ?? {});
    };
    /** Keep `route`'s answers waiting; the returned function releases them. */
    const hold = (route: string): (() => void) => {
      let release!: () => void;
      holds.set(route, new Promise<void>((resolve) => (release = resolve)));
      return release;
    };
    const asWho = (r: Req): string | null => {
      const credential = r.authorization?.startsWith("Bearer ") ? r.authorization.slice(7) : (r.body?.otk ?? null);
      return credential === null ? (r.body?.address ?? null) : (issuedTo.get(credential) ?? null);
    };
    const of = (method: string, path: string, origin?: string) =>
      reqs.filter((r) => r.method === method && r.path === path && (origin === undefined || r.origin === origin));
    const api = new TokenbarApi({ origin: API, barOrigin: BAR, fetch: fetchImpl as typeof fetch, credentials: A });
    return { api, reqs, routes, hold, of, asWho, issuedTo };
  }

  it("switching A → B while A's Bar sign-in is in flight never hands A's Bar JWT to B's call, nor sends A's call as B", async () => {
    const d = twoAccounts();
    const release = d.hold("POST BAR:/login");
    const aCall = d.api.call("GET", "/tables").catch((e: unknown) => e);
    await until(() => d.of("POST", "/login", BAR).length === 1, "A's sign-in waits on Bar POST /login");
    d.api.setCredentials(B);
    const bCall = d.api.call("GET", "/tables");
    await until(() => d.of("POST", "/login", BAR).length === 2, "B signs in on its own, never joining A's sign-in");
    release();
    const [aOut, bOut] = await Promise.all([aCall, bCall]);
    expect(aOut).toBeInstanceOf(ApiError);
    expect((aOut as ApiError).message).toContain("credentials changed");
    expect(bOut.status).toBe(200);
    // Exactly one GET /tables, as B; B's own login, OTK and sign-in.
    expect(d.of("GET", "/tables").map(d.asWho)).toEqual([B.address]);
    expect(d.of("POST", "/login", API).map(d.asWho)).toEqual([A.address, B.address]);
    expect(d.of("POST", "/login", BAR).map(d.asWho)).toEqual([A.address, B.address]);
    // A's Bar JWT was never kept for B: B's next call reuses B's own, and nothing of A's is held.
    await d.api.call("GET", "/tables");
    expect(d.of("POST", "/login", BAR)).toHaveLength(2);
    expect(d.of("GET", "/tables").map(d.asWho)).toEqual([B.address, B.address]);
    expect(d.api.secrets().filter((s) => d.issuedTo.get(s) === A.address)).toEqual([]);
  });

  it("switching A → B after A's OTK is minted: A's OTK is never exchanged, and B's Bar JWT is B's", async () => {
    const d = twoAccounts();
    const release = d.hold("POST /tokens");
    const aCall = d.api.call("GET", "/tables").catch((e: unknown) => e);
    await until(() => d.of("POST", "/tokens").length === 1, "A's mint waits on POST /tokens");
    d.api.setCredentials(B);
    release();
    expect(await aCall).toBeInstanceOf(ApiError);
    expect(d.of("POST", "/login", BAR)).toHaveLength(0); // A's OTK was not exchanged after the switch
    expect((await d.api.call("GET", "/tables")).status).toBe(200);
    expect(d.of("POST", "/login", BAR).map(d.asWho)).toEqual([B.address]);
    expect(d.of("GET", "/tables").map(d.asWho)).toEqual([B.address]);
  });

  it("a 401 on a call started under A, after switching to B, is returned as it is: never retried, nor anything sent, as B", async () => {
    for (const [method, path, warm] of [
      ["POST", "/beer/transfer", "/tables"], // a Bar mutation (the Bar JWT)
      ["POST", "/messages", "/me"], // a platform mutation (the platform JWT)
    ] as const) {
      const d = twoAccounts();
      expect((await d.api.call("GET", warm)).status).toBe(200); // A holds its credential already
      const route = `${method} ${path}`;
      d.routes[route] = () => ({ status: 401, json: { status: 401, reason: "credential_expired" } });
      const release = d.hold(route);
      const sentBefore = d.reqs.length;
      const pending = d.api.call(method, path, { body: { to: "x@id.example.test", amount: 1 }, headers: { "Idempotency-Key": "pay-1" } });
      await until(() => d.of(method, path).length === 1, `${route} sent as A`);
      d.api.setCredentials(B);
      release();
      const res = await pending;
      expect({ route, status: res.status }).toEqual({ route, status: 401 });
      expect(d.of(method, path).map(d.asWho)).toEqual([A.address]); // one attempt, as A
      expect(d.reqs.slice(sentBefore).filter((r) => d.asWho(r) === B.address)).toEqual([]); // no login, sign-in or retry as B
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
    expect(d.api.secrets()).toEqual([]); // A's JWT was not cached after the clear
  });
});
