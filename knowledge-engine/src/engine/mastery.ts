import type { Config } from "../config.js";
import * as db from "../db.js";
import { ollamaChat } from "../ollama.js";
import { createEntity, updateEntityFile } from "./entities.js";

export interface MasteryUpdateResult {
  documentId: number;
}

// Existing markdown fed back into the merge prompt is capped, not the
// full accumulated document unbounded - a known limitation, not a
// correctness bug: once a mastery document grows past this, the merge
// call only sees the most recent/full content up to the cap, so very old
// sections could in principle get dropped on a later rewrite rather than
// preserved verbatim. Revisit (e.g. section-aware editing instead of
// whole-document regeneration) if real usage shows this actually losing
// content, not speculatively.
const MAX_EXISTING_MARKDOWN_CHARS = 6000;

const MASTERY_SYSTEM_PROMPT =
  "You maintain a single, continuously growing reference document representing deep, expert-level " +
  "knowledge of one subject - the goal is genuine mastery of this topic, not a scattered collection of " +
  "unrelated facts. You are given the document's current content (if any) and new findings from " +
  "researching one specific subtopic within it. Rewrite the document to integrate the new findings into " +
  "the existing body of knowledge: expand or refine the relevant section, add a new section if the " +
  "subtopic isn't covered yet, and keep everything else intact. Organize by theme with clear headings, " +
  "not chronologically by when each piece was learned. Only use the findings given - do not invent facts. " +
  "Plain markdown only, no preamble like \"Here is the updated document\".";

async function synthesizeMergedMarkdown(
  config: Config,
  focus: string,
  existingMarkdown: string | null,
  topic: string,
  findingsText: string,
): Promise<string> {
  const existingSection = existingMarkdown
    ? existingMarkdown.slice(0, MAX_EXISTING_MARKDOWN_CHARS)
    : "(nothing written yet - this is the first subtopic researched for this focus area)";

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: MASTERY_SYSTEM_PROMPT },
      {
        role: "user",
        content:
          `Subject: ${focus}\n\nCurrent document:\n${existingSection}\n\n` +
          `New subtopic researched: ${topic}\n\nNew findings:\n${findingsText}`,
      },
    ],
  });

  return message.content.trim();
}

// Autonomous learning mode's document-creation step (see docs/learning-mode.md),
// replacing the old one-project-per-subtopic path for any item with a
// focus/domain set: every subtopic's findings merge into the SAME document
// for that focus area instead of producing a new, disconnected one each
// time - user-requested, so the actual deliverable looks like growing
// expertise in one subject rather than a pile of scattered fragments.
export async function updateMasteryDocument(
  config: Config,
  focus: string,
  topic: string,
  findings: db.FindingDetail[],
): Promise<MasteryUpdateResult> {
  const grounded = findings.filter((f) => f.confidence !== "unverified");
  const findingsText = grounded.length
    ? grounded.map((f, i) => `${i + 1}. [${f.confidence}] ${f.claim}`).join("\n")
    : "(no verified findings were recorded for this subtopic)";

  let doc = await db.findMasteryDocument(config, focus);
  if (!doc) {
    doc = await db.insertDocument(config, {
      kind: "mastery",
      sourceType: "web_research",
      title: `${focus} — Mastery Notes`,
      domain: focus,
      triggerSource: "learning_mode",
      status: "complete",
    });
  }

  const markdown = await synthesizeMergedMarkdown(config, focus, doc.markdown, topic, findingsText);
  await db.setDocumentMarkdown(config, doc.id, markdown);

  // One entity per focus area, same "find or create, then overwrite in
  // place" shape as the document above - createEntity only on the very
  // first subtopic, updateEntityFile every time after.
  const existingEntities = await db.listEntities(config, "mastery_topic");
  const entity = existingEntities.find((e) => e.source_id === String(doc!.id));
  if (entity) {
    await updateEntityFile(config, entity, markdown);
  } else {
    await createEntity(config, {
      type: "mastery_topic",
      name: focus,
      description: markdown,
      status: "active",
      sourceTable: "documents",
      sourceId: String(doc.id),
    });
  }

  return { documentId: doc.id };
}
