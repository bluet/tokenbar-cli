// inbound-tags.ts — the account's own D30 `+tag` words (steering "Founder decisions — 2026-12-11" item 5): the tag
// shape the server checks (packages/messaging/src/inbound-tags.ts), and the read every tool shows a list through.
// tokenbar_comm_prefs_set sets the list (comm-prefs.ts); a GET /me/held entry's `tags` are the words of that list a
// held sender wrote after a `+` in this account's address (admission.ts). Any sender may write any tag, so a tag shows
// how the sender addressed this account, never who it is. Pure: no imports but the untrusted-text helpers.

import { neutralize, oneLine } from "./untrusted.ts";

/** At most this many entries in inbound_tags (messaging inbound-tags.ts MAX_INBOUND_TAGS). */
export const INBOUND_TAGS_MAX = 20;
/** A tag (messaging inbound-tags.ts INBOUND_TAG_RE): 1-32 lowercase ASCII letters, digits, `_` or `-`, a letter or digit first. */
export const INBOUND_TAG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The tags in `v` a tool shows: the strings that are tags, each once, in the order given; anything else is dropped. */
export function inboundTagList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const t of v) if (typeof t === "string" && INBOUND_TAG_RE.test(t) && !out.includes(t)) out.push(t);
  return out;
}

/** Tags joined for a line of text (each already a tag; neutralize and oneLine are defense in depth). */
export const inboundTagsText = (tags: readonly string[]): string => tags.map((t) => neutralize(oneLine(t, 32))).join(", ");
