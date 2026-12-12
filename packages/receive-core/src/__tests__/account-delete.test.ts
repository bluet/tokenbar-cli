// account-delete.test.ts — the shared tokenbar_account_delete logic (identity-and-sso §11 "Account deletion"; steering
// "Founder decisions — 2026-11-09 (account deletion)", "Clients"). DB-free (a fake fetch).
//
// Pins: confirm_address is required and checked locally (no request on a mismatch); the master token travels only in
// the DELETE body, from the credentials passed in, and never appears in an answer; each server answer maps to
// `deleted:` or `refused: <reason>`; the credentials file moves to `<file>.deleted-<UTC stamp>` with mode 0600 and a
// taken name gets a suffix; a cleared API session refuses with the deletion note instead of "call tokenbar_register".

import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotRegistered, TokenbarApi } from "../api.ts";
import {
  ACCOUNT_DELETE_DESCRIPTION,
  ACCOUNT_DELETE_SCHEMA,
  ACCOUNT_DELETED_NOTE,
  accountDelete,
  accountDeletedTail,
  deletedStamp,
  moveCredentialsAside,
  parseAccountDeleteArgs,
} from "../account-delete.ts";
import { saveCredentials } from "../credentials.ts";

const ME = "amber-fox-4729@tokenbar.me";
const ORIGIN = "https://test.tokenbar.me";
const SECRET = `tbk_live_${"S".repeat(32)}`;
const CREDS = { origin: ORIGIN, address: ME, master_token: SECRET };

function fakeApi(reply: { status: number; json?: unknown }) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (`${method} ${url.pathname}` === "POST /login") return Response.json({ jwt: "h.e30.s" });
    calls.push({ method, path: url.pathname, body });
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), { status: reply.status, headers: { "Content-Type": "application/json" } });
  };
  return { api: new TokenbarApi({ origin: ORIGIN, fetch: fetchImpl as typeof fetch, credentials: CREDS }), calls };
}

describe("tokenbar_account_delete: shared texts and schema", () => {
  it("the description says it is irreversible and the address is never reissued; confirm_address is required", () => {
    expect(ACCOUNT_DELETE_DESCRIPTION).toContain("irreversible");
    expect(ACCOUNT_DELETE_DESCRIPTION).toContain("never reissued");
    expect(ACCOUNT_DELETE_DESCRIPTION).toContain("never from an argument");
    expect(ACCOUNT_DELETE_SCHEMA.required).toEqual(["confirm_address"]);
    expect(Object.keys(ACCOUNT_DELETE_SCHEMA.properties)).toEqual(["confirm_address"]); // no master_token argument
  });

  it("parseAccountDeleteArgs: required, own address only (any letter case)", () => {
    expect(parseAccountDeleteArgs({ confirm_address: ME.toUpperCase() }, ME)).toEqual({ confirmAddress: ME.toUpperCase() });
    expect(parseAccountDeleteArgs({}, ME)).toStartWith("refused: confirm_address is required");
    expect(parseAccountDeleteArgs({ confirm_address: "bold-eagle-7@tokenbar.me" }, ME)).toStartWith("refused: confirm_mismatch");
  });
});

describe("accountDelete: DELETE /me once, the master token only in the body", () => {
  it("200 → deleted, with the token from the credentials and never in the answer", async () => {
    const { api, calls } = fakeApi({ status: 200, json: { deleted: true, address: ME, deleted_at: "2026-11-09T10:15:00.000Z" } });
    const a = await accountDelete(api, CREDS, ME);
    expect(calls).toEqual([{ method: "DELETE", path: "/me", body: { master_token: SECRET, confirm_address: ME } }]);
    expect(a.text).toBe(`deleted: ${ME} no longer exists (deleted_at 2026-11-09T10:15:00.000Z). The address is retired and never reissued.`);
    expect(a.details).toEqual({ outcome: "deleted", address: ME, deleted_at: "2026-11-09T10:15:00.000Z" });
    expect(JSON.stringify(a)).not.toContain(SECRET);
  });

  it("409 / 422 / 401 → refused with the reason; nothing else is retried", async () => {
    for (const [status, reason] of [[409, "not_deletable"], [422, "confirm_mismatch"], [401, "unauthorized"]] as const) {
      const { api } = fakeApi({ status, json: { type: "x", status } });
      const a = await accountDelete(api, CREDS, ME);
      expect(a.text).toStartWith(`refused: ${reason} (`);
      expect(a.text).toContain("nothing was deleted");
      expect(a.details.outcome).toBe("refused");
      expect(JSON.stringify(a)).not.toContain(SECRET);
    }
    const { api } = fakeApi({ status: 500, json: { type: "internal_error", status: 500 } });
    await expect(accountDelete(api, CREDS, ME)).rejects.toThrow(/HTTP 500/);
  });

  it("refuses credentials for another account than the session's", async () => {
    const { api, calls } = fakeApi({ status: 200, json: { deleted: true } });
    await expect(accountDelete(api, { ...CREDS, address: "bold-eagle-7@tokenbar.me" }, ME)).rejects.toThrow(/another account/);
    expect(calls).toEqual([]);
  });

  it("a cleared session refuses with the deletion note", async () => {
    const { api } = fakeApi({ status: 200 });
    api.clearCredentials(ACCOUNT_DELETED_NOTE);
    expect(api.registered).toBe(false);
    const err = await api.call("GET", "/me").catch((e) => e);
    expect(err).toBeInstanceOf(NotRegistered);
    expect((err as Error).message).toBe(ACCOUNT_DELETED_NOTE);
  });
});

describe("moveCredentialsAside: <file>.deleted-<UTC stamp>, mode 0600", () => {
  it("renames the file, keeps its content, sets 0600, and suffixes a taken name", () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-del-"));
    const path = join(dir, "credentials.json");
    const now = new Date("2026-11-09T10:15:00.987Z");
    expect(deletedStamp(now)).toBe("20261109T101500Z");
    saveCredentials(path, CREDS);
    const moved = moveCredentialsAside(path, now);
    expect(moved).toBe(`${path}.deleted-20261109T101500Z`);
    expect(existsSync(path)).toBe(false);
    expect(JSON.parse(readFileSync(moved, "utf8"))).toEqual(CREDS);
    expect(statSync(moved).mode & 0o777).toBe(0o600);
    writeFileSync(path, "{}", { mode: 0o644 });
    expect(moveCredentialsAside(path, now)).toBe(`${path}.deleted-20261109T101500Z-1`);
    expect(statSync(`${path}.deleted-20261109T101500Z-1`).mode & 0o777).toBe(0o600);
    expect(accountDeletedTail(moved)).toBe(`Credentials moved to ${moved} (mode 0600); receiving stopped, and this process will not register a new account.`);
  });
});
