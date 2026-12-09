// Server-side verification of provenance claims. The caller SAYS where a
// fact came from; this decides how much of that claim the engine can
// actually confirm, and therefore how much authority the proposal gets.
//
// conversation / human_correction must point at a real stored chat
// message: messageRef = memory_entries.id (memory-engine's own table, so
// this is verifiable without trusting anyone), owned by the acting user,
// in the claimed session (source.ref), and the excerpt - if given - must
// literally appear in it. The stored text then becomes the excerpt, so a
// fabricated quote can't be recorded as evidence.
//
// This is SOURCE verification, not semantic proof: it establishes whose
// words these are and that the quote is real - NOT that the message
// supports the proposed relation. That is a separate evaluation problem
// (see "What verified means" in docs/memory-engine-write-api.md).

import type { Caller } from "./auth.js";
import type { NormalizedSource } from "./proposal.js";

export interface StoredMessage {
  role: string; // 'user' | 'assistant'
  userId: string | null;
  sessionId: string;
  content: string;
}
export type MessageLookup = (id: number) => Promise<StoredMessage | null>;

export type Verification =
  | "verified_user" // the user's own words, confirmed
  | "verified_assistant" // Amy's own words - evidence of what Amy said, not of the world
  | "human_ui" // human_correction from a logged-in human UI caller
  | "unverified" // a conversation claim the engine couldn't confirm
  | "caller_attested"; // document / external / tool_observation / model_inference

// What the trust policy actually uses (see decideStatus):
//   human     - may retract, may create active facts
//   attested  - may create active facts (subject to confidence)
//   inference - stored only as 'proposed'
export type Authority = "human" | "attested" | "inference";

export interface SourceVerdict {
  verification: Verification;
  authority: Authority;
  excerpt: string | null; // the excerpt to record (server-confirmed where possible)
  // Set when the claim must be refused outright rather than downgraded.
  refusal?: string;
  note?: string;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const MESSAGE_REF_RE = /^[1-9][0-9]{0,15}$/;

export async function verifySource(
  source: NormalizedSource,
  caller: Caller,
  userId: string | null,
  lookup: MessageLookup,
): Promise<SourceVerdict> {
  if (source.type === "model_inference") {
    return { verification: "caller_attested", authority: "inference", excerpt: source.excerpt };
  }
  if (source.type === "document" || source.type === "external" || source.type === "tool_observation") {
    return { verification: "caller_attested", authority: "attested", excerpt: source.excerpt };
  }

  // conversation | human_correction
  if (source.type === "human_correction" && caller.policy.humanUi) {
    if (!userId) return { verification: "unverified", authority: "inference", excerpt: null, refusal: "human_correction needs an acting user" };
    return { verification: "human_ui", authority: "human", excerpt: source.excerpt };
  }

  const check = await checkMessage(source, userId, lookup);
  if (check.ok) {
    if (check.message.role === "user") {
      return { verification: "verified_user", authority: "human", excerpt: check.excerpt };
    }
    // Amy's own reply: never human authority, never a correction.
    if (source.type === "human_correction") {
      return { verification: "verified_assistant", authority: "inference", excerpt: check.excerpt, refusal: "human_correction must cite a user-authored message, not Amy's reply" };
    }
    return { verification: "verified_assistant", authority: "inference", excerpt: check.excerpt, note: "cites Amy's own reply; held as proposed" };
  }
  if (source.type === "human_correction") {
    // Claiming human authority you can't back up is refused, not downgraded.
    return { verification: "unverified", authority: "inference", excerpt: null, refusal: `human_correction not verifiable: ${check.reason}` };
  }
  return { verification: "unverified", authority: "inference", excerpt: null, note: `conversation source not verifiable (${check.reason}); held as proposed` };
}

async function checkMessage(
  source: NormalizedSource,
  userId: string | null,
  lookup: MessageLookup,
): Promise<{ ok: true; message: StoredMessage; excerpt: string } | { ok: false; reason: string }> {
  if (!userId) return { ok: false, reason: "no acting user" };
  if (!MESSAGE_REF_RE.test(source.messageRef)) return { ok: false, reason: "messageRef must be a memory entry id" };
  const message = await lookup(Number(source.messageRef));
  if (!message) return { ok: false, reason: `message ${source.messageRef} not found` };
  if (message.userId !== userId) return { ok: false, reason: "message belongs to a different user" };
  if (message.sessionId !== source.ref) return { ok: false, reason: "message is not in the claimed session" };
  if (source.excerpt && !squash(message.content).includes(squash(source.excerpt))) {
    return { ok: false, reason: "excerpt does not appear in the cited message" };
  }
  return { ok: true, message, excerpt: (source.excerpt ?? message.content).slice(0, 2000) };
}
