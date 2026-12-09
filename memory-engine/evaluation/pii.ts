// No-real-personal-data check for the evaluation corpus.
//
// Allowlist, not denylist: every capitalized token anywhere in the corpus
// must appear in placeholders.json, split into reviewed placeholder names
// (people, organizations, places, products) and ordinary capitalized words
// (sentence starts, "I", month names). A new proper noun therefore fails the
// check until someone adds it to the reviewed list. Contact-shaped strings
// (emails, URLs, phone/ID numbers) are rejected outright unless they use the
// reserved example domains. An optional local denylist (EVAL_PII_DENYLIST_FILE,
// one term per line, never committed) catches specific real names on top.
import { readFileSync } from "node:fs";
import type { Corpus } from "./corpus.js";

export function readDenylist(): string[] {
  const p = process.env.EVAL_PII_DENYLIST_FILE;
  if (!p) return [];
  return readFileSync(p, "utf8").split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
}

export interface Placeholders {
  names: string[];
  commonWords: string[];
}

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const URL_RE = /\bhttps?:\/\/([^\s/]+)/gi;
const EXAMPLE_DOMAIN = /(^|\.)example\.(com|org|net)$/i;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;
// 10+ digits in one run of digits and separators: phone, card, account numbers.
const LONG_NUMBER = /(?:\+?\d[\d\s().-]*){10,}/;
const CAPITALIZED = /\b[A-Z][A-Za-z]*\b/g;

export function corpusStrings(corpus: Corpus): Array<{ where: string; text: string }> {
  const out: Array<{ where: string; text: string }> = [];
  const add = (where: string, v: unknown) => {
    if (typeof v === "string") out.push({ where, text: v });
    else if (Array.isArray(v)) v.forEach((x, i) => add(`${where}[${i}]`, x));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) add(`${where}.${k}`, x);
  };
  for (const u of corpus.users) add(`user ${u.id}`, { displayName: u.displayName, note: u.note });
  for (const t of corpus.turns) add(`turn ${t.id}`, t.content);
  for (const f of corpus.facts) add(`fact ${f.id}`, { summary: f.summary, relation: f.relation, note: f.note });
  for (const q of corpus.queries) add(`query ${q.id}`, { text: q.text, note: q.note });
  return out;
}

export function scanForPersonalData(corpus: Corpus, denylist: string[]): string[] {
  const errors: string[] = [];
  const allowed = new Set([...corpus.placeholders.names, ...corpus.placeholders.commonWords]);
  const unknown = new Map<string, string>();
  const deny = denylist.map((d) => d.trim()).filter(Boolean)
    .map((d) => new RegExp(`\\b${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"));

  for (const { where, text } of corpusStrings(corpus)) {
    for (const m of text.matchAll(EMAIL)) if (!EXAMPLE_DOMAIN.test(m[1])) errors.push(`pii: ${where}: email address outside example domains`);
    for (const m of text.matchAll(URL_RE)) if (!EXAMPLE_DOMAIN.test(m[1])) errors.push(`pii: ${where}: URL outside example domains`);
    if (SSN.test(text)) errors.push(`pii: ${where}: SSN-shaped number`);
    if (LONG_NUMBER.test(text)) errors.push(`pii: ${where}: phone/card/account-shaped number (10+ digits)`);
    for (const m of text.matchAll(CAPITALIZED)) if (!allowed.has(m[0]) && !unknown.has(m[0])) unknown.set(m[0], where);
    for (const re of deny) if (re.test(text)) errors.push(`pii: ${where}: matches a denylisted term`);
  }
  for (const [word, where] of unknown) {
    errors.push(`pii: ${where}: capitalized token "${word}" is not in placeholders.json (add it to names only if it is a placeholder)`);
  }
  return errors;
}
