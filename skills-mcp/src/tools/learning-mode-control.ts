import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { errorResult, textResult } from "../types.js";

// Calls event-bus's POST /learning-mode/toggle directly (same always-on
// infra tier as goal_manage's eventBusUrl call) - the real continuous
// drain/branch/document/notify loop lives in event-bus and knowledge-engine
// (see docs/learning-mode.md), this tool only flips the on/off switch and
// records which chat thread to post proactive updates into.
export function registerLearningModeControl(server: McpServer, config: Config, chatSessionId?: string): void {
  server.registerTool(
    "learning_mode_control",
    {
      title: "Start or stop autonomous learning mode",
      description:
        "Start or stop an open-ended, continuous self-directed learning mode: while it's on, you " +
        "pick topics on your own, research them, write up what you find as real documents, branch " +
        "into related follow-up topics, and post updates right here in this conversation as you go. " +
        "Use this ONLY on an explicit instruction to start/stop this ongoing mode (e.g. 'start " +
        "learning mode', 'go learn about stuff on your own for a while', 'stop learning mode') - " +
        "NOT for a single one-off research request on a specific topic, that's research_task's job. " +
        "When starting, extract a `focus` from whatever the user said about what to research (e.g. " +
        "'focus on AI developments and technology', 'keep it related to my own interests, like AI and " +
        "tech') - if they didn't say anything about what to focus on, omit it and the mode keeps " +
        "whatever focus was set last time (or none).",
      inputSchema: {
        enabled: z.boolean().describe("true to start learning mode, false to stop it."),
        focus: z
          .string()
          .max(500, "must be at most 500 characters")
          .optional()
          .describe(
            "Only when enabled=true and the user described what to focus on - free text like 'AI " +
              "developments and technology'. Omit to keep the existing focus unchanged.",
          ),
      },
    },
    async ({ enabled, focus }) => {
      if (enabled && !chatSessionId) {
        return errorResult(
          "Can't start learning mode without a chat session to post updates into.",
        );
      }
      try {
        const res = await fetch(`${config.eventBusUrl}/learning-mode/toggle`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled, sessionId: chatSessionId, focus }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          return errorResult(`learning-mode/toggle returned ${res.status}: ${body}`);
        }
        return textResult(
          enabled
            ? `Learning mode is on${focus ? `, focused on ${focus}` : ""} - I'll start researching topics on my own and post updates here as I go.`
            : "Learning mode is off - I'll stop picking up new topics once anything currently in progress finishes.",
        );
      } catch (e) {
        return errorResult(`learning_mode_control failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );
}
