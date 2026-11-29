import type { Config } from "../config.js";
import * as db from "../db.js";
import { ollamaChat, parseJsonContent } from "../ollama.js";
import { createEntity, updateEntityFile } from "./entities.js";

export interface MasteryUpdateResult {
  documentId: number;
}

interface MasterySection {
  heading: string;
  content: string;
}

// User-requested (2026-11-28): the original design fed the whole
// accumulated document (capped) back into one "rewrite everything" call -
// correctly flagged at the time as a scaling problem (a large document
// could lose old content on a later rewrite), and the user asked for the
// real fix before it actually happened: figure out whether new findings
// belong to an existing section, need a new section, or are substantial
// enough to deserve becoming their own separate document - then only
// touch what actually needs to change. Sections are stored in
// documents.metadata as {heading, content}[] (not a new table - see
// db.setDocumentMetadata); documents.markdown is deterministically
// rendered from them so every existing reader of .markdown (chat-ui's
// /research/[id] page, etc.) keeps working unchanged.
function renderMarkdown(focus: string, sections: MasterySection[]): string {
  if (sections.length === 0) return `# ${focus}\n\n(nothing researched yet)`;
  return [`# ${focus}`, ...sections.map((s) => `## ${s.heading}\n\n${s.content}`)].join("\n\n");
}

function getSections(doc: db.DocumentRow): MasterySection[] {
  const raw = (doc.metadata as { sections?: unknown })?.sections;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (s): s is MasterySection => typeof s === "object" && s !== null && typeof (s as MasterySection).heading === "string",
  );
}

const PLACEMENT_SYSTEM_PROMPT =
  "You maintain a structured mastery document for one subject, organized into named sections. Given a " +
  "new subtopic that was just researched and the list of section headings that already exist (each with a " +
  "short gist of its content), decide ONE of three things: (1) \"update_section\" - the new findings belong " +
  "in an existing section (pick its exact heading from the list), (2) \"new_section\" - the new findings " +
  "deserve a new section within this same document (propose a short heading), or (3) \"separate_document\" - " +
  "the new findings are substantial and distinct enough in scope that they deserve to become their own " +
  "dedicated document rather than a section here (propose a short heading/title for it). Prefer " +
  "update_section when the subtopic is clearly a deeper layer of something already covered; prefer " +
  "new_section for a genuinely new but still closely related angle; prefer separate_document only when the " +
  "subtopic is large/deep enough on its own to warrant its own full write-up (e.g. it could fill a document " +
  "by itself), not just because it's a little different. Respond with exactly one JSON object: " +
  '{"action": "update_section" | "new_section" | "separate_document", "heading": string}. ' +
  "For update_section, heading must exactly match one of the existing headings given.";

async function decidePlacement(
  config: Config,
  focus: string,
  sections: MasterySection[],
  topic: string,
  findingsText: string,
): Promise<{ action: "update_section" | "new_section" | "separate_document"; heading: string }> {
  if (sections.length === 0) {
    return { action: "new_section", heading: topic };
  }

  // Only headings + a short gist of each section, never full section
  // content - this is what keeps the decision call cheap and bounded
  // regardless of how large the overall document has grown.
  const sectionList = sections.map((s, i) => `${i + 1}. ${s.heading} - ${s.content.slice(0, 150).replace(/\n/g, " ")}...`).join("\n");

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: PLACEMENT_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Subject: ${focus}\n\nExisting sections:\n${sectionList}\n\nNew subtopic: ${topic}\n\nNew findings:\n${findingsText}`,
      },
    ],
    format: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["update_section", "new_section", "separate_document"] },
        heading: { type: "string" },
      },
      required: ["action", "heading"],
    },
  });

  const parsed = parseJsonContent<{ action: unknown; heading: unknown }>(message.content, {
    action: "new_section",
    heading: topic,
  });
  const action =
    parsed.action === "update_section" || parsed.action === "separate_document" ? parsed.action : "new_section";
  const heading = typeof parsed.heading === "string" && parsed.heading.trim() ? parsed.heading.trim() : topic;

  // update_section requires an exact match against a real heading - a
  // close-but-not-exact match from the model falls back to new_section
  // rather than silently creating a dangling reference.
  if (action === "update_section" && !sections.some((s) => s.heading === heading)) {
    return { action: "new_section", heading: topic };
  }
  return { action, heading };
}

const SECTION_SYSTEM_PROMPT =
  "You write or update one section of a larger mastery document for a subject - the rest of the document " +
  "is handled separately, you only ever see and produce this one section. Given the section's current " +
  "content (if any) and new findings, write the updated section: integrate the new findings into what's " +
  "already there if anything exists, or write a fresh section if not. Well-organized, concise, factual. " +
  "Only use the findings given - do not invent facts. Plain markdown only, no heading line (the heading is " +
  'tracked separately), no preamble like "Here is the updated section".';

async function synthesizeSection(
  config: Config,
  existingContent: string | undefined,
  topic: string,
  findingsText: string,
): Promise<string> {
  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: SECTION_SYSTEM_PROMPT },
      {
        role: "user",
        content:
          `Current section content:\n${existingContent || "(nothing written yet)"}\n\n` +
          `New subtopic researched: ${topic}\n\nNew findings:\n${findingsText}`,
      },
    ],
  });
  return message.content.trim();
}

async function upsertMasteryEntity(config: Config, focus: string, documentId: number, markdown: string): Promise<void> {
  const existingEntities = await db.listEntities(config, "mastery_topic");
  const entity = existingEntities.find((e) => e.source_id === String(documentId));
  if (entity) {
    await updateEntityFile(config, entity, markdown);
  } else {
    await createEntity(config, {
      type: "mastery_topic",
      name: focus,
      description: markdown,
      status: "active",
      sourceTable: "documents",
      sourceId: String(documentId),
    });
  }
}

// Autonomous learning mode's document-creation step (see docs/learning-mode.md),
// replacing the old one-project-per-subtopic path for any item with a
// focus/domain set. Section-aware: only the decision call (headings +
// gists) and the one section actually being touched ever reach an LLM
// call - the document can grow indefinitely without any single call's
// context growing with it, unlike the original whole-document-rewrite
// design this replaces.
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
      metadata: { sections: [] },
    });
  }

  const sections = getSections(doc);
  const placement = await decidePlacement(config, focus, sections, topic, findingsText);

  if (placement.action === "separate_document") {
    // Substantial/distinct enough to warrant its own full write-up rather
    // than a section of the root document - the root document still gets
    // a short pointer section so it stays a complete map of everything
    // learned, linking out to the deep-dive instead of containing it.
    const subMarkdown = await synthesizeSection(config, undefined, topic, findingsText);
    const subDoc = await db.insertDocument(config, {
      kind: "mastery_subtopic",
      sourceType: "web_research",
      title: placement.heading,
      domain: focus,
      triggerSource: "learning_mode",
      status: "complete",
      metadata: { parentDocumentId: doc.id },
    });
    await db.setDocumentMarkdown(config, subDoc.id, subMarkdown);

    sections.push({
      heading: placement.heading,
      content: `See the dedicated document on "${placement.heading}" (document #${subDoc.id}) for full depth.`,
    });
    await db.setDocumentMetadata(config, doc.id, { sections });
    await db.setDocumentMarkdown(config, doc.id, renderMarkdown(focus, sections));
    await upsertMasteryEntity(config, focus, doc.id, renderMarkdown(focus, sections));
    return { documentId: subDoc.id };
  }

  const existingIndex = sections.findIndex((s) => s.heading === placement.heading);
  const existingContent = existingIndex >= 0 ? sections[existingIndex].content : undefined;
  const newContent = await synthesizeSection(config, existingContent, topic, findingsText);

  if (existingIndex >= 0) {
    sections[existingIndex] = { heading: placement.heading, content: newContent };
  } else {
    sections.push({ heading: placement.heading, content: newContent });
  }

  await db.setDocumentMetadata(config, doc.id, { sections });
  const markdown = renderMarkdown(focus, sections);
  await db.setDocumentMarkdown(config, doc.id, markdown);
  await upsertMasteryEntity(config, focus, doc.id, markdown);

  return { documentId: doc.id };
}
