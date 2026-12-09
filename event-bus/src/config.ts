export interface Config {
  port: number;
  postgres: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
  };
  // n8n_chat_histories lives in n8n's own database, not events - notify
  // writes there directly, same as coding-orchestrator's notify.ts does.
  n8nDatabase: string;
  honchoApiKey?: string;
  honchoWorkspaceId: string;
  // How many days of no goal_progress_log activity before the nudge
  // workflow considers a goal stale.
  goalStaleDays: number;
  // Same idea, for task_contexts - see getStaleTasks/POST /tasks/nudge-check.
  taskStaleDays: number;
  // How many chat.message_received events must accumulate since
  // scanner_state's last_run before /skill-gap-check tells
  // skill_gap_scanner it's actually worth running its Honcho+Ollama
  // reasoning, instead of that running on a fixed schedule regardless of
  // whether anything happened.
  skillGapCheckMessages: number;
  // Optional, same "clear degradation, not a crash" pattern as
  // honchoApiKey: notifyOwnerDirect() logs and drops instead of throwing
  // when unset. Used only for the orphaned-high-priority-event escalation
  // path (see index.ts) - not required for any other event-bus behavior.
  discordBotToken?: string;
  discordAllowedUserId?: string;
  // Always-on internal infra, real default rather than optional/undefined -
  // same tier as eventBusUrl elsewhere in this project. Lets calendar-watch.ts
  // reuse skills-mcp's existing Google Calendar auth instead of duplicating
  // the service-account key into this image too.
  skillsMcpUrl: string;
  // How close to an event's start time (minutes) before /calendar/poll-check
  // fires the one-time "starting soon" reminder for it.
  calendarReminderLeadMinutes: number;
  // How far ahead (hours) each poll asks skills-mcp for upcoming events.
  calendarPollLookaheadHours: number;
  // Read-only pools into databases event-bus doesn't otherwise own, same
  // precedent as n8nDatabase above - just the database name differs, same
  // Postgres host/user/password. Used only by work-level.ts to answer
  // "is a coding or research task currently running."
  codingTasksDbName: string;
  researchDbName: string;
  // How many hours of continuous low work-level must pass between
  // idle-reflection reasoning runs (see /idle-reflection-check).
  idleReflectionMinHours: number;
  // Real gap found via live testing: the research queue only ever drained
  // on a calendar wake-event (a specific "Wake Up"-titled event) - with
  // none ever created, two real topics sat at 'pending' for over a day
  // with zero attempts to drain them. This gates an independent periodic
  // drain on /calendar/poll-check's existing ~10min cadence, same
  // scanner_state-throttle pattern as idleReflectionMinHours above, so
  // draining doesn't depend on the user maintaining a calendar convention.
  researchQueueDrainMinHours: number;
  // Separate, stricter cooldown specifically for the "message the user
  // directly" outcome (see /idle-reflection-check's canMessageUser and
  // /idle-reflection-messaged) - deliberately independent of
  // idleReflectionMinHours so silent skill proposals can still queue up
  // more often than proactive DMs are allowed to fire.
  idleReflectionMessageMinHours: number;
  // Overnight digest (see digest.ts): minimum hours between proactive
  // digest DMs - deliberately independent of any calendar-side cadence,
  // so a mis-detected "wake" event or a poll re-run can never double-send.
  overnightDigestMinHours: number;
  ollamaHost: string;
  digestModel: string;
  tavilyApiKey?: string;
  // Always-on internal infra, same tier as skillsMcpUrl above - used by
  // POST /goals (auto-seeding the research queue on goal creation) and
  // POST /calendar/poll-check (draining the research queue on wake). See
  // the "Self-Learning Research Queue" plan.
  knowledgeEngineUrl: string;
  // Phase 3 of the infrastructure rebuild - the decision/project/growth
  // ledger. Always-on internal infra, same tier as knowledgeEngineUrl -
  // POST /goals fires a fire-and-forget episode write here on a real new
  // goal, same pattern as its existing research-queue auto-seed call.
  graphitiServiceUrl: string;
  // Amy's Display (see docs/amy-display.md). IANA zone for the times the
  // display renders server-side - containers run in UTC, the screen is in
  // the user's home.
  displayTimeZone: string;
  // Optional override of the services the system view / offline alert
  // watch: comma-separated "Name=url" pairs. Empty = built-in defaults
  // (display/views.ts's healthTargets).
  displayHealthTargets: Array<{ name: string; url: string }>;
  // Master switch for contextual (unrequested) display changes - research
  // results, coding-task alerts, service-down alerts. Explicit requests
  // through the display_* tools always work regardless.
  displayAutoEnabled: boolean;
  // gpu-metrics sidecar (nvidia-smi wrapper) - live GPU readings for the
  // display. Optional: unreachable just means GPU components show "–".
  gpuMetricsUrl: string;
}

function parseHealthTargets(raw: string | undefined): Array<{ name: string; url: string }> {
  if (!raw) return [];
  return raw
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      return idx > 0 ? { name: pair.slice(0, idx).trim(), url: pair.slice(idx + 1).trim() } : undefined;
    })
    .filter((t): t is { name: string; url: string } => Boolean(t?.name && t.url));
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const postgresPassword = env.POSTGRES_PASSWORD;
  if (!postgresPassword) {
    throw new Error("POSTGRES_PASSWORD is required");
  }

  return {
    port: env.PORT ? Number(env.PORT) : 3004,
    postgres: {
      host: env.POSTGRES_HOST || "postgres",
      port: env.POSTGRES_PORT ? Number(env.POSTGRES_PORT) : 5432,
      // Dedicated database, same precedent as `research`/`coding_tasks`.
      database: env.EVENT_BUS_DB_NAME || "events",
      user: env.POSTGRES_USER || "assistant",
      password: postgresPassword,
    },
    n8nDatabase: env.N8N_DB_NAME || "n8n",
    // Optional, not required at startup: notifySession() skips the Honcho
    // call (but still writes to n8n_chat_histories) if this is unset, same
    // "clear degradation, not a crash" pattern used everywhere else.
    honchoApiKey: env.HONCHO_API_KEY || undefined,
    honchoWorkspaceId: env.HONCHO_WORKSPACE_ID || "smart-assistant",
    goalStaleDays: env.GOAL_STALE_DAYS ? Number(env.GOAL_STALE_DAYS) : 7,
    taskStaleDays: env.TASK_STALE_DAYS ? Number(env.TASK_STALE_DAYS) : 7,
    skillGapCheckMessages: env.SKILL_GAP_CHECK_MESSAGES ? Number(env.SKILL_GAP_CHECK_MESSAGES) : 10,
    discordBotToken: env.DISCORD_BOT_TOKEN || undefined,
    discordAllowedUserId: env.DISCORD_ALLOWED_USER_ID || undefined,
    skillsMcpUrl: env.SKILLS_MCP_URL || "http://skills-mcp:3001",
    calendarReminderLeadMinutes: env.CALENDAR_REMINDER_LEAD_MINUTES
      ? Number(env.CALENDAR_REMINDER_LEAD_MINUTES)
      : 30,
    calendarPollLookaheadHours: env.CALENDAR_POLL_LOOKAHEAD_HOURS
      ? Number(env.CALENDAR_POLL_LOOKAHEAD_HOURS)
      : 24,
    codingTasksDbName: env.CODING_TASKS_DB_NAME || "coding_tasks",
    researchDbName: env.RESEARCH_DB_NAME || "research",
    idleReflectionMinHours: env.IDLE_REFLECTION_MIN_HOURS ? Number(env.IDLE_REFLECTION_MIN_HOURS) : 4,
    // Shorter than idleReflectionMinHours - draining doesn't message the
    // user directly (results fold into the next digest), so it's lower
    // stakes and can run more often.
    researchQueueDrainMinHours: env.RESEARCH_QUEUE_DRAIN_MIN_HOURS ? Number(env.RESEARCH_QUEUE_DRAIN_MIN_HOURS) : 2,
    idleReflectionMessageMinHours: env.IDLE_REFLECTION_MESSAGE_MIN_HOURS
      ? Number(env.IDLE_REFLECTION_MESSAGE_MIN_HOURS)
      : 24,
    overnightDigestMinHours: env.OVERNIGHT_DIGEST_MIN_HOURS ? Number(env.OVERNIGHT_DIGEST_MIN_HOURS) : 20,
    ollamaHost: env.OLLAMA_HOST || "http://ollama:11434",
    digestModel: env.DIGEST_MODEL || "qwen3:8b",
    tavilyApiKey: env.TAVILY_API_KEY || undefined,
    knowledgeEngineUrl: env.KNOWLEDGE_ENGINE_URL || "http://knowledge-engine:3005",
    graphitiServiceUrl: env.GRAPHITI_SERVICE_URL || "http://graphiti-service:3012",
    displayTimeZone: env.DISPLAY_TIMEZONE || env.TZ || "America/Los_Angeles",
    displayHealthTargets: parseHealthTargets(env.DISPLAY_HEALTH_TARGETS),
    displayAutoEnabled: env.DISPLAY_AUTO_ENABLED !== "false",
    gpuMetricsUrl: env.GPU_METRICS_URL || "http://gpu-metrics:3020/gpu",
  };
}
