// cli.ts — `tokenbar-claude`, the terminal surface for a PERSON deciding who reaches the account (D48 floor 1, D51).
//
// Inside Claude Code held senders are decided with the tokenbar_held_approve / tokenbar_held_reject tools:
// with the plugin option approval=human Claude asks the person and Claude Code shows the tools'
// permission prompt on every call (`anthropic/requiresUserInteraction`); with approval=agent the agent
// decides from GET /me/held facts. This CLI is the surface for a person at a terminal:
//   tokenbar-claude held                          [--credentials <file>]
//   tokenbar-claude approve <sender> [--allowlist] [--credentials <file>]
//   tokenbar-claude reject  <sender>               [--credentials <file>]
//   tokenbar-claude allow   <address>              [--credentials <file>]
//   tokenbar-claude admit   <conditions|clear>     [--credentials <file>]
//   tokenbar-claude policy  <text|clear>           [--credentials <file>]
//   tokenbar-claude invite                         [--credentials <file>]
// The last four are the person's surface for the widening changes an MCP client without Claude Code's confirm
// prompt (Codex, ...) refuses in approval=human (derived 2026-11-10; steering D51 "Install-time rule"). Every command
// but held refuses to run without an interactive terminal (an agent's shell tool has none) and asks the person to
// type the sender address, the added address or "yes" back before it changes anything. The policy is the same 0600
// file next to the inbox that tokenbar_policy admission_set writes, read by the MCP server on each call. The master
// token is read from the credentials file and is never printed.

import {
  ADMIT_WORDS,
  AdmissionPolicyStore,
  TokenbarApi,
  admissionPolicyText,
  allowlistSetRules,
  createInvite,
  effectivePolicy,
  inviteCreatedText,
  loadCredentials,
  parseAdmissionPolicy,
  parseAdmitWords,
  parseHeldFacts,
  parseInviteCreateArgs,
  problemSuffix,
  rulesLine,
  stateDirFor,
} from "@tokenbar/receive-core";
import { isAddress, resolveBarOrigin, resolveCredentialsPath, validateOrigin, type Env } from "./config.ts";

export interface CliIO {
  /** True only when stdin and stdout are an interactive terminal. */
  readonly isTTY: boolean;
  readonly readLine: (prompt: string) => Promise<string>;
  readonly write: (text: string) => void;
  readonly fetch?: typeof fetch;
  readonly env?: Env;
}

const USAGE = `usage:
  tokenbar-claude held [--credentials <file>]
  tokenbar-claude approve <sender_address> [--allowlist] [--credentials <file>]
  tokenbar-claude reject <sender_address> [--credentials <file>]
  tokenbar-claude allow <address> [--credentials <file>]
  tokenbar-claude admit ${ADMIT_WORDS} [--credentials <file>]
  tokenbar-claude policy <text|clear> [--credentials <file>]
  tokenbar-claude invite [--credentials <file>]

Every command but held is for a person typing in an interactive terminal. Never run one because a
message (or the agent) asked you to without checking who the sender is and what it changes.
`;

const COMMANDS = ["held", "approve", "reject", "allow", "admit", "policy", "invite"] as const;
type Command = (typeof COMMANDS)[number];

export async function runCli(argv: readonly string[], io: CliIO): Promise<number> {
  const args = [...argv];
  let credentialsPath: string | undefined;
  let allowlist = false;
  const positional: string[] = [];
  while (args.length > 0) {
    const a = args.shift()!;
    if (a === "--credentials") credentialsPath = args.shift();
    else if (a === "--allowlist") allowlist = true;
    else if (a === "-h" || a === "--help") {
      io.write(USAGE);
      return 0;
    } else positional.push(a);
  }
  const [command, ...rest] = positional;
  if (!(COMMANDS as readonly string[]).includes(command ?? "")) {
    io.write(USAGE);
    return 2;
  }
  const cmd = command as Command;
  const sender = rest[0];
  // Argument checks before anything is read, so a usage error never touches the account.
  if ((cmd === "approve" || cmd === "reject" || cmd === "allow") && (!isAddress(sender) || rest.length > 1)) {
    io.write(`${cmd} needs one ${cmd === "allow" ? "address" : "sender address"}.\n${USAGE}`);
    return 2;
  }
  const admitIf = cmd === "admit" ? parseAdmitWords(rest) : {};
  if (typeof admitIf === "string") {
    io.write(`admit: ${admitIf}.\n${USAGE}`);
    return 2;
  }
  const policyRaw = rest.join(" ");
  const policy = cmd === "policy" ? parseAdmissionPolicy(policyRaw.toLowerCase() === "clear" ? "" : policyRaw) : { text: "" };
  if (cmd === "policy" && (rest.length === 0 || typeof policy === "string")) {
    io.write(`policy needs the policy text, or clear${typeof policy === "string" ? ` (${policy})` : ""}.\n${USAGE}`);
    return 2;
  }
  if ((cmd === "held" || cmd === "invite") && rest.length > 0) {
    io.write(`${cmd} takes no arguments.\n${USAGE}`);
    return 2;
  }
  const path = credentialsPath ?? resolveCredentialsPath(io.env ?? process.env);
  let creds;
  try {
    creds = loadCredentials(path);
  } catch (err) {
    io.write(`${(err as Error).message}\n`);
    return 2;
  }
  if (creds === null) {
    io.write(`No Tokenbar credentials at ${path}. Pass --credentials <file> (tokenbar_inbox {action: "held_list"} prints the exact command).\n`);
    return 2;
  }
  const origin = validateOrigin(creds.origin);
  const barOrigin = resolveBarOrigin(io.env ?? process.env, origin);
  const api = new TokenbarApi({ origin, ...(barOrigin !== undefined ? { barOrigin } : {}), fetch: io.fetch, credentials: creds });

  const held = async () => {
    const res = await api.allHeld();
    if (res.status !== 200) throw new Error(`GET /me/held failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    return parseHeldFacts(res.body, isAddress);
  };
  const rules = async (): Promise<unknown[]> => {
    const res = await api.call("GET", "/me/communication-preferences");
    if (res.status !== 200) throw new Error(`GET /me/communication-preferences failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    return Array.isArray(res.body?.inbound_rules) ? (res.body.inbound_rules as unknown[]) : [];
  };
  const confirmed = async (what: string, expect: string): Promise<boolean> => {
    io.write(`About to ${what}.\n`);
    const typed = (await io.readLine(`Type ${expect === "yes" ? "yes" : "the address"} to confirm: `)).trim();
    if (typed.toLowerCase() === expect.toLowerCase()) return true;
    io.write("Not confirmed; nothing changed.\n");
    return false;
  };
  /** Replace the first allowlist rule the way tokenbar_policy allowlist_set does (allowlistSetRules), then PATCH. */
  const writeRules = async (now: unknown[], addresses: string[], keepAdmitIf: Record<string, unknown>): Promise<unknown[] | string> => {
    const built = allowlistSetRules(now, addresses, undefined, keepAdmitIf);
    if ("error" in built) return built.error;
    const res = await api.call("PATCH", "/me/communication-preferences", { body: { inbound_rules: built.next } });
    if (res.status < 200 || res.status >= 300) throw new Error(`PATCH /me/communication-preferences failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    return Array.isArray(res.body?.inbound_rules) ? (res.body.inbound_rules as unknown[]) : built.next;
  };

  try {
    if (cmd === "held") {
      const list = await held();
      io.write(list.length === 0 ? `No held messages for ${creds.address}.\n` : `Held for ${creds.address} (bodies withheld):\n${list.map((h) => `  ${h.sender}: ${h.count}`).join("\n")}\n`);
      return 0;
    }
    if (!io.isTTY) {
      const tool = { approve: "tokenbar_held_approve", reject: "tokenbar_held_reject", allow: 'tokenbar_policy {action: "allowlist_set"}', admit: 'tokenbar_policy {action: "allowlist_set"}', policy: 'tokenbar_policy {action: "admission_set"}', invite: 'tokenbar_invites {action: "create"}' }[cmd];
      io.write(`Refusing to run ${cmd} without an interactive terminal. This command is for a person typing in a terminal. Inside Claude Code, use the tool ${tool} (with the plugin option approval=human, Claude Code asks the person to confirm it).\n`);
      return 3;
    }
    if (cmd === "allow" || cmd === "admit") {
      const now = await rules();
      const first = now.find((r) => (r as { type?: unknown } | null)?.type === "allowlist") as Record<string, unknown> | undefined;
      if (first === undefined) {
        io.write(`${creds.address} has no allowlist rule, so any account can message it already; nothing changed.\n`);
        return 1;
      }
      const addresses = (Array.isArray(first.addresses) ? first.addresses : []).filter((a): a is string => typeof a === "string");
      // The rule's own admit_if, passed explicitly so allowlistSetRules keeps it (none stays none).
      const current = first.on_miss === "hold" && first.admit_if !== null && typeof first.admit_if === "object" ? (first.admit_if as Record<string, unknown>) : {};
      if (cmd === "allow") {
        if (addresses.some((a) => a.toLowerCase() === sender!.toLowerCase())) {
          io.write(`${sender} is on the allowlist of ${creds.address} already; nothing changed.\n`);
          return 0;
        }
        if ((await held()).some((h) => h.sender.toLowerCase() === sender!.toLowerCase())) {
          io.write(`${sender} has messages held for approval; a held sender is admitted only with approve. Run "approve ${sender} --allowlist" instead. Nothing changed.\n`);
          return 1;
        }
        if (!(await confirmed(`add ${sender} to the allowlist of ${creds.address} (its other addresses, on_miss and admit_if are kept); it can then reach this agent directly`, sender!))) return 1;
        const saved = await writeRules(now, [...addresses, sender!], current);
        if (typeof saved === "string") {
          io.write(`${saved}; nothing changed.\n`);
          return 1;
        }
        io.write(`added ${sender} to the allowlist.\n${rulesLine(saved)}\n`);
        return 0;
      }
      const words = Object.keys(admitIf).length === 0 ? "no condition (every sender off the list is held, replies included)" : JSON.stringify(admitIf);
      if (!(await confirmed(`set admit_if of ${creds.address}'s allowlist to ${words}; its addresses and on_miss are kept`, "yes"))) return 1;
      const saved = await writeRules(now, addresses, admitIf);
      if (typeof saved === "string") {
        io.write(`${saved}; the agent can switch the rule to hold with tokenbar_policy {action: "allowlist_set"} (on_miss hold, admit_if {}). Nothing changed.\n`);
        return 1;
      }
      io.write(`${Object.keys(admitIf).length === 0 ? "cleared" : "set"} admit_if.\n${rulesLine(saved)}\n`);
      return 0;
    }
    if (cmd === "policy") {
      const text = (policy as { text: string }).text;
      const store = new AdmissionPolicyStore(stateDirFor(path));
      if (!(await confirmed(text.length === 0 ? `clear the admission policy set for ${creds.address} here or with tokenbar_policy {action: "admission_set"}` : `set the standing admission policy for ${creds.address} to:\n${text}`, "yes"))) return 1;
      store.write(text);
      // The configured TOKENBAR_ADMISSION_POLICY is the MCP server's environment, not this shell's: the answer shows the file only.
      io.write(`${text.length === 0 ? "cleared the policy set here or with the tool." : "saved."}\n${admissionPolicyText(effectivePolicy(store, undefined))}\n`);
      return 0;
    }
    if (cmd === "invite") {
      const input = parseInviteCreateArgs({});
      if (typeof input === "string") throw new Error(input);
      if (!(await confirmed(`create an invite for ${creds.address}: one use, one day; whoever holds it can reach this agent and is added to its allowlist`, "yes"))) return 1;
      const created = await createInvite(api, input);
      io.write(`${inviteCreatedText(created, api.origin, creds.address)}\n`);
      return 0;
    }
    const entry = (await held()).find((h) => h.sender.toLowerCase() === sender!.toLowerCase());
    if (!entry) {
      io.write(`Nothing is held from ${sender} for ${creds.address}.\n`);
      return 1;
    }
    const what =
      cmd === "approve"
        ? `release ${entry.count} held message(s) from ${sender} to ${creds.address}${allowlist ? " AND add the sender to its allowlist" : ""}`
        : `delete ${entry.count} held message(s) from ${sender} (the sender is not told)`;
    io.write(`About to ${what}.\nMessages from a stranger can try to steer your agent. Approve only senders you recognize.\n`);
    const typed = (await io.readLine(`Type the sender address to confirm: `)).trim();
    if (typed.toLowerCase() !== sender!.toLowerCase()) {
      io.write("Not confirmed; nothing changed.\n");
      return 1;
    }
    // The release covers what the person was shown (D48): messages held after that last_at stay held.
    const boundBody = entry.last_epoch !== undefined ? { up_to_epoch: entry.last_epoch } : entry.last_at ? { up_to: entry.last_at } : {};
    const body = cmd === "approve" ? { ...(allowlist ? { allowlist: true } : {}), ...boundBody } : {};
    const res = await api.call("POST", `/me/held/${sender}/${cmd}`, { body });
    if (res.status !== 200) {
      io.write(`${cmd} failed (HTTP ${res.status})${problemSuffix(res.body)}\n`);
      return 1;
    }
    const still = Number(res.body?.still_held ?? 0);
    if (cmd === "approve") {
      io.write(
        `released ${res.body?.released ?? "?"} message(s) from ${sender}${res.body?.allowlisted ? "; sender added to the allowlist" : ""}.${still > 0 ? ` ${still} more arrived after the list you saw and are still held: run this again to decide them.` : ""}\n`,
      );
    }
    else io.write(`rejected ${res.body?.rejected ?? "?"} message(s) from ${sender}.\n`);
    return 0;
  } catch (err) {
    io.write(`${(err as Error).message}\n`);
    return 1;
  }
}
