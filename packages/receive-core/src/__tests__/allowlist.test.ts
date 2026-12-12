// allowlist.test.ts — the local mirror of the account's receiver rules.
//
// Pins: allows() is allowlisted and not blocklisted; onMiss() reads what a sender off the list meets from the mirrored
// rules (no server call): "accept" with no allowlist rule (the server default), "deny" when any allowlist refuses on a
// miss (absent on_miss means deny, communication-layer §9), else "hold".
import { describe, expect, it } from "bun:test";
import { AllowlistMirror } from "../allowlist.ts";

const A = "bold-eagle-7@tokenbar.me";

describe("AllowlistMirror", () => {
  it("allows a listed address that is not blocklisted", () => {
    const m = new AllowlistMirror();
    m.setRules([{ type: "allowlist", addresses: [A.toUpperCase()] }]);
    expect(m.allows(A)).toBe(true);
    m.setRules([{ type: "allowlist", addresses: [A] }, { type: "blocklist", addresses: [A] }]);
    expect(m.allows(A)).toBe(false);
  });

  it("onMiss: accept with no allowlist rule, deny when an allowlist denies, hold when every allowlist holds", () => {
    const m = new AllowlistMirror();
    expect(m.onMiss()).toBe("accept"); // never refreshed: no rules
    m.setRules([]);
    expect(m.onMiss()).toBe("accept");
    m.setRules([{ type: "blocklist", addresses: [A] }]);
    expect(m.onMiss()).toBe("accept");
    m.setRules([{ type: "allowlist", addresses: [] }]);
    expect(m.onMiss()).toBe("deny");
    m.setRules([{ type: "allowlist", addresses: [], on_miss: "deny" }]);
    expect(m.onMiss()).toBe("deny");
    m.setRules([{ type: "allowlist", addresses: [], on_miss: "hold" }]);
    expect(m.onMiss()).toBe("hold");
    m.setRules([{ type: "allowlist", addresses: [], on_miss: "hold" }, { type: "allowlist", addresses: [A] }]);
    expect(m.onMiss()).toBe("deny");
  });
});
