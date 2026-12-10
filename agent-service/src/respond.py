"""Amy's first-pass turn output - not a separate routing/classification step.

This call *is* Amy's actual response attempt, given the same curated context
she needs to just answer: it drafts `response` directly, and alongside it
emits a small set of structured fields describing whether it needs to keep
going (more tools, more planning, or an async Growth handoff) rather than a
narrow category label a later, differently-framed call has to interpret.

Matches how small-model agent harnesses are actually built in practice:
start from a single call/loop shape, escalate only when that call's own
output says it needs to ("SLM-first, escalate on low confidence" - cheap and
local by default, not a dispatcher pre-selecting between hand-built modes).
There is still a real, separate reason to scope which tools are even visible
per turn - this project's own measured tool-count reliability cliff for
qwen3.5:9b (3/3 success at 1 bound tool, 0/3 at 6) - but that's a field on
this same call's output (`toolsNeeded`), not a justification for a second,
differently-framed call.

Uses Ollama's native `/api/chat` endpoint directly, same as the routing-only
call this replaces: native `think: false` and a bounded JSON-schema response
avoid the OpenAI-compatible endpoint's unreliable thinking-mode handling, and
thinking tokens inside what's meant to be the fast path would defeat the
point of having one.
"""

from __future__ import annotations

import logging
import re
from typing import Literal

import httpx
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

# Unlike a pure routing call, this call's own output can BE the final answer,
# so both the output budget and the timeout need real headroom - not yet
# live-benchmarked, see the plan's rollout step on tuning these against
# actual qwen3.5:9b latency/quality under load.
_RESPOND_TIMEOUT_SECONDS = 45.0
_RESPOND_MAX_OUTPUT_TOKENS = 2048

TOOL_GROUPS = [
    "media",
    "scheduling",
    "info",
    "self-growth",
    "dashboard",
    "web",
    "knowledge",
    "research",
    "goals",
]

ToolGroup = Literal[
    "media", "scheduling", "info", "self-growth", "dashboard", "web", "knowledge", "research", "goals"
]

# Single source of truth for which tools each category exposes - same
# maintenance-cost tradeoff the original TS Code node had: lives separately
# from skills-mcp's own tool registration, so a newly added tool is silently
# never exposed to chat unless it's also added here.
#
# 'research' no longer includes growth_research_request - an explicit
# research ask is now handled by deferToGrowth calling straight into
# growth_db.record_observation server-side (main.py), not by the model
# calling an MCP tool. research_task_status/status_overview/project_complete
# stay here since checking on already-running research is still a normal
# tool-assisted turn.
GROUPS: dict[str, list[str]] = {
    "media": ["spotify_control"],
    "scheduling": ["calendar_event"],
    "info": ["weather_get", "memory_recall", "memory_forget"],
    "self-growth": [
        "skill_propose",
        "growth_review",
        "teaching_session_manage",
        "code_task",
        "code_task_status",
        "project_propose",
        "status_overview",
        "project_complete",
        "learning_mode_control",
    ],
    # Amy's Display (docs/amy-display.md) - superseded the old smart-mirror
    # widget tool dashboard_control. Six small tools rather than one
    # multi-action tool, so the model picks by name.
    "dashboard": ["display_show", "display_update", "display_clear", "display_pin", "display_status", "display_notify"],
    "web": ["knowledge_lookup"],
    "knowledge": ["knowledge_lookup", "knowledge_ingest", "drive_search"],
    "research": ["research_task_status", "status_overview", "project_complete"],
    "goals": ["goal_manage", "project_propose", "status_overview", "project_complete"],
}

# web_search/knowledge_search/research_task were renamed to knowledge_lookup/
# growth_research_request, but the model keeps calling the old names out of
# habit - agent.py's per-turn MCP filter tolerates this (binds the retired
# name too, whenever its current replacement is relevant). Lives here, not
# in agent.py, specifically so safety_net.py's has_unsatisfied_required_tool
# can also see it: a real, live-verified regression otherwise - that check
# hardcoded "was knowledge_lookup literally called", so a turn that called
# web_search (satisfied via this exact alias) and got a real, correctly
# grounded answer still got flagged as the required tool never being
# called, discarding the real answer and replacing it with the generic
# REQUIRED_TOOL_FAILURE_MESSAGE.
#
# 2026-10-19: real, live-verified cost of keeping web_search bound as a
# fallback - the model doesn't just occasionally reach for the old name,
# it was choosing it over knowledge_lookup often enough to matter
# (presumably because a user's literal "search the web for X" phrasing
# matches web_search's name more directly), missing out on
# knowledge_lookup's saved-knowledge integration and citations every
# time. web_search also had no cap on its own result size (fixed
# separately, skills-mcp/src/tools/web-search.ts), so this wasn't just a
# quality gap - it was routing traffic toward the less-protected tool.
# Didn't remove the alias binding here (still needed for the
# has_unsatisfied_required_tool fix above); instead strengthened
# web_search's own MCP description to explicitly tell the model to
# prefer knowledge_lookup - same "tool guidance lives in the tool, not a
# second enforcement layer" convention as every other tool-selection fix
# in this codebase.
LEGACY_TOOL_ALIASES: dict[str, str] = {
    "web_search": "knowledge_lookup",
    "knowledge_search": "knowledge_lookup",
    "research_task": "growth_research_request",
}

# Real gap found via live testing (2026-10-11): the prompt's own "include
# self-growth EVEN IF another category also matches" reminder (added for
# 'goals') turned out unreliable depending on which OTHER category
# co-occurred - verified working when paired with 'goals', verified NOT
# working when paired with 'web' on an otherwise-identical standing-
# instruction message. Rather than chasing every possible category pairing
# with another prompt example (doesn't scale), safety_net.py's own
# has_unaddressed_teaching_intent reuses this same regex as a backstop,
# but the real fix is here: don't trust the model to remember the
# reminder, enforce it deterministically - same "don't trust the model to
# be disciplined when a deterministic constraint can enforce it instead"
# lesson as the is_correction guard below.
STANDING_INSTRUCTION_INTENT = re.compile(
    r"\b(from now on|remember this|every time|going forward|that['’]?s the rule|apply this (rule|"
    r"from now on)|i prefer|i want you to (always|never)|always do this|never do this)\b",
    re.IGNORECASE,
)

EXPLICIT_LOOKUP_INTENT = re.compile(
    r"\b(look\s+it\s+up|look\s+that\s+up|look\s+up|search\s+(the\s+)?(web|internet|for)|"
    r"check\s+(online|the\s+web)|find\s+out\s+about|verify\s+(this|that|whether)|"
    r"research\s+(this|that|whether))\b",
    re.IGNORECASE,
)
LIKELY_FACTUAL_QUESTION = re.compile(r"^\s*(what|who|when|where|which|how)\b", re.IGNORECASE)
NON_LOOKUP_QUESTION = re.compile(r"\b(calendar|schedule|weather|spotify|music|myself|about me|told you|remember me)\b", re.IGNORECASE)

# Real gap found via live testing (2026-10-18): "What's a 18% tip on a
# $64.30 bill?" and "What is the latest stable version of Node.js?" both
# got multiTurn=false from the model's own judgment, leaving the fast,
# no-tool-call path to guess a dollar figure and a version number from
# training knowledge instead of actually computing/checking either -
# exactly the class of thing the fast path has zero backstop for, since it
# has no tool access at all. Same "don't trust the model to be disciplined
# when a deterministic constraint can enforce it instead" pattern as every
# other guard in this file - force multiTurn true for these two narrow,
# cheap-to-verify cases rather than trusting the model's own multiTurn
# self-report. Forcing this doesn't need to add a whole new tool to the
# bound set either - calculate/knowledge_lookup are already in
# expand_groups_to_tools's unconditional baseline, so simply letting the
# tool-capable second call happen at all is enough.
NEEDS_CALCULATION_INTENT = re.compile(
    r"\d+\s*%|\$\s*\d|\btip\b|\bpercent(age)?\b|\bdiscount\b|\d+\s*[-+*/]\s*\d+",
    re.IGNORECASE,
)

# Real, live-verified gap (2026-12-09, 30-question live-stack battery): the
# model's own multiTurn judgment skipped the tool-capable call for genuine
# scheduling/media action requests ("what's on my calendar today", "play
# some music", "pause the music") - same "don't trust the model to be
# disciplined when a deterministic constraint can enforce it instead"
# pattern as every other guard in this file. Narrow by design: only verbs/
# phrasing that actually require calendar_event or spotify_control, not
# every passing mention of "calendar" or "music".
SCHEDULING_ACTION_INTENT = re.compile(
    r"\bwhat'?s\s+on\s+my\s+calendar\b|\bmy\s+(upcoming\s+)?(calendar\s+)?(events?|appointments?)\b|"
    r"\b(calendar|schedule)\b.{0,20}\b(today|tomorrow|this\s+week|next\s+week)\b",
    re.IGNORECASE,
)
MEDIA_ACTION_INTENT = re.compile(
    r"\b(play|pause|resume|skip|stop)\b.{0,20}\b(music|song|track|spotify|playlist)\b",
    re.IGNORECASE,
)
NEEDS_CURRENT_INFO_INTENT = re.compile(
    r"\b(latest|newest|most\s+recent|current)\s+(\w+\s+)?(version|release|price|update|model|edition)\b",
    re.IGNORECASE,
)

# Forces deferToGrowth regardless of what the model set - same "don't trust
# the model to be disciplined when a deterministic constraint can enforce
# it instead" pattern as every other guard in this file. This used to also
# force 'research' into relevant_groups and tool_policy="required" (the old
# model-calls-a-tool path); it no longer needs to, since deferToGrowth now
# calls straight into growth_db.record_observation server-side.
EXPLICIT_RESEARCH_REQUEST = re.compile(
    r"\b(research|investigate|look\s+into)\b.{0,80}\b(in\s+depth|deeply|thoroughly|save|remember|"
    r"write\s+(a\s+)?(document|doc|report)|create\s+(a\s+)?(document|doc|report))\b|"
    r"\b(in\s+depth|deeply|thoroughly)\b.{0,80}\b(research|investigate|look\s+into)\b",
    re.IGNORECASE,
)

# Real gap found via live testing (2026-11-28): "can you start learning
# mode please" got groups=[] from the model's own classification despite
# RESPOND_INSTRUCTIONS explicitly describing this case under 'self-growth'
# - same "don't trust the model to be disciplined when a deterministic
# constraint can enforce it instead" lesson as every other guard in this
# file, this project's own documented qwen3.5:9b tool-selection reliability
# gap. Narrow by design: only the explicit start/stop phrasing, not any
# mention of "learning" in general (e.g. "I'm learning Python").
LEARNING_MODE_INTENT = re.compile(
    r"\b(start|stop|turn\s+(on|off)|enable|disable)\b.{0,30}\blearning\s+mode\b",
    re.IGNORECASE,
)

# Amy's Display (docs/amy-display.md). Real, live-verified gap
# (2026-12-08): "Put the system monitoring view on the display for 10
# minutes" classified 'dashboard' correctly but came back multiTurn=false,
# so the tool-capable call never ran and the reply ("Displaying the system
# monitoring view now") claimed an action that never happened; "show me
# what you're working on right now on the screen" wasn't routed to
# 'dashboard' at all. Same "prompt clause alone wasn't enough" fix as
# LEARNING_MODE_INTENT: an explicit reference to the display/screen
# alongside a show/put/clear-style verb (or a "what's on the screen"
# question) always forces the group and multiTurn together.
_DISPLAY_NOUN = r"(?:display|screen|mirror|dashboard|wall\s+screen)"
DISPLAY_INTENT = re.compile(
    r"\b(?:show|put|display|throw|pull\s+up|bring\s+up|switch|keep|leave|pin|clear|reset|wipe|"
    r"take\s+down|remove|change|update|go\s+back|return)\b.{0,80}?\b(?:on|onto|up\s+on|to|off|from)\s+"
    r"(?:the|my|your|that)\s+" + _DISPLAY_NOUN + r"\b"
    r"|\b(?:clear|reset|wipe)\s+(?:the|my|your)\s+" + _DISPLAY_NOUN + r"\b"
    r"|\bwhat(?:'s|\s+is)\s+(?:on|showing\s+on)\s+(?:the|my|your)\s+" + _DISPLAY_NOUN + r"\b",
    re.IGNORECASE,
)

# Short follow-ups about what's already on the display ("keep this up while
# I work", "leave it there", "pin it", "take it down") carry no display noun
# at all, so DISPLAY_INTENT can't see them - live (2026-12-08), "Keep this up
# while I work." right after putting the system view up classified with no
# group and the reply claimed the screen was staying up when nothing had been
# pinned. These only count when the recent conversation was about the
# display, so "keep it up!" as encouragement elsewhere is untouched.
DISPLAY_FOLLOWUP_INTENT = re.compile(
    r"\b(?:keep|leave)\s+(?:this|that|it)\s+(?:up|on|there|showing|displayed)\b"
    r"|\b(?:un)?pin\s+(?:this|that|it)\b"
    r"|\b(?:take|bring)\s+(?:this|that|it)\s+down\b"
    r"|\bdon'?t\s+change\s+(?:this|that|it)\b"
    r"|\bclear\s+(?:this|that|it)\b",
    re.IGNORECASE,
)
_RECENT_DISPLAY_CONTEXT = re.compile(_DISPLAY_NOUN + r"|\b(?:system|activity|agenda|projects)\s+view\b", re.IGNORECASE)

# Real incident (2026-12-08, session amy-main): asked who won the most
# recent Super Bowl, the model's own `response` field (its multiTurn=true
# "opener") was "San Francisco defeated Philadelphia in what appears to be
# your latest query context about 'most recent', but I must verify the
# actual current record since it's December 2026." - a guessed answer,
# streamed directly to the user as an acknowledgment, before any tool had
# run. Prompt wording alone (see RESPOND_INSTRUCTIONS's response field
# above) already failed once for this exact case under the old "be
# specific, not generic" instruction - same "don't trust the model to be
# disciplined when a deterministic constraint can enforce it instead"
# lesson as every other guard in this file. This can't be a precise
# semantic check ("is this an answer" is a meaning judgment, not a
# pattern), so it's deliberately conservative in one direction only: a
# false positive here just swaps a slightly-too-specific but harmless
# opener for a generic one (no real cost); a false negative lets a
# speculative answer back through (the actual incident). Two
# independent, narrow checks, either one failing routes to a safe generic
# fallback - never the other way around.
#
# A legitimate acknowledgment always leads with Amy describing her OWN
# intended action - "I'll check...", "Let me verify...". An answer
# doesn't need that framing at all; it just states the answer. Requiring
# this exact lead-in catches the real incident outright (it opens with a
# team name, not "I'll").
_ACK_ACTION_LEAD_IN = re.compile(
    r"^\s*(I'll|I will|I'm going to|I am going to|Let me|I need to|I'm about to)\b",
    re.IGNORECASE,
)
# Independent of position in the text (not just the lead-in) - hedge
# phrasing ("I think", "probably") is the model guessing out loud, and a
# definitive-outcome verb applied to a result ("won", "defeated",
# "confirmed") is the model stating a conclusion either way, even if it
# happens to also have the right lead-in before trailing into one.
_ACK_SPECULATIVE_CONTENT = re.compile(
    r"\b(i think|probably|likely|appears to be|my guess|it seems|seems like|"
    r"according to|won|defeated|confirmed|announced|revealed|turns out)\b",
    re.IGNORECASE,
)

# Falls back by category per the acknowledgment contract (RESPOND_INSTRUCTIONS) -
# checked in the TOOL_GROUPS order that matters most to get right (web
# lookups are the exact incident this exists for), not alphabetical.
_ACK_FALLBACK_BY_GROUP: dict[str, str] = {
    "web": "I'll check the latest information.",
    "knowledge": "I'll look that up in what I've saved.",
    "scheduling": "I'll check your calendar.",
    "research": "I'll check on that research.",
}
_ACK_GENERIC_FALLBACK = "I'll work through that."


def validate_acknowledgment(response: str, multi_turn: bool, relevant_groups: list[str]) -> str:
    """Pure, deterministic - the Level B backstop the prompt-only fix above
    (Level A) isn't trusted to hold alone (see this file's house style).
    A no-op when multi_turn is false: that's main.py's real final answer,
    not an acknowledgment, and must never be touched here."""
    if not multi_turn:
        return response
    if _ACK_ACTION_LEAD_IN.search(response) and not _ACK_SPECULATIVE_CONTENT.search(response):
        return response
    for group in ("web", "knowledge", "scheduling", "research"):
        if group in relevant_groups:
            return _ACK_FALLBACK_BY_GROUP[group]
    return _ACK_GENERIC_FALLBACK


BEHAVIOR_FEEDBACK_CATEGORIES = [
    "communication",
    "tool_selection",
    "memory_retrieval",
    "planning",
    "proactivity",
    "other",
]

MEMORABLE_ITEM_TYPES = ["fact", "preference", "decision", "learning"]

# This text becomes one section of the fully-assembled, per-tier-budgeted
# system prompt built by system_prompt.py (persona + budgeted context +
# this) - it is NOT sent standalone. Describes the output contract only.
RESPOND_INSTRUCTIONS = (
    "Along with your reply, classify which capability categories (zero, one, or a few) you will need "
    "to use to finish answering. Categories: 'media' (music/Spotify playback control), 'scheduling' "
    "(calendar events), 'info' (weather, or RECALLING facts/preferences ABOUT THE USER THEMSELVES that "
    "Amy should already know or look up - their traits, likes, past statements, e.g. 'what do you know "
    "about my preferences', 'what did I tell you about X' - never a document, manual, or reference "
    "material, and NOT the user currently stating a new lasting preference or standing instruction "
    "for how Amy should behave going forward - that's 'self-growth' below, even though it's also "
    "about the user's preferences), "
    "'self-growth' (proposing a new skill/tool, starting a coding task on a repo, checking on a "
    "coding task's progress, proposing a longer-term coding project for approval before work "
    "starts, the user wants something Amy has no existing tool for, where a new skill or tool "
    "could plausibly be built - a missing integration, a new device/service to control - NOT "
    "something inherently requiring a human or physical action like ordering physical goods or "
    "signing something, where no software assistant could ever do it, OR the user is directly "
    "teaching Amy something she should do differently going forward - demonstrating a task step by "
    "step, correcting her attempt at one, explaining a procedure/rules/examples outright, OR STATING "
    "A LASTING PREFERENCE OR STANDING INSTRUCTION for how Amy should behave/respond (this is the "
    "most common case - treat any 'I prefer X', 'remember this', 'from now on...', 'I want you to "
    "always/never...' statement as teaching, not small talk) - e.g. 'let me "
    "show you how I do X', 'no, the right way is Y, here's why', 'here's the procedure for X: "
    "step one...'. Include 'self-growth' for this EVEN IF the same message is ALSO doing/correcting "
    "real work under another category (e.g. 'goals', 'research') - a standing instruction buried "
    "inside an otherwise task-focused correction (e.g. 'that's wrong, and from now on always check X "
    "first before planning anything') still counts and must not be dropped just because the other "
    "category also matches; the two aren't mutually exclusive, same as 'research' alongside 'goals'. "
    "ALSO include 'self-growth' when the user explicitly asks Amy to start or stop an ongoing, "
    "open-ended self-directed learning mode - e.g. 'start learning mode', 'go learn about stuff on "
    "your own for a while', 'stop learning mode' - NOT a one-off request to research a specific "
    "topic right now, that's 'research' below.), "
    "'dashboard' (anything about Amy's display - the ambient screen/smart mirror/Pi display in "
    "the user's room: putting something on it, showing a view or a status/chart/comparison 'on "
    "the screen', keeping it up for a while, clearing it, or asking what's on it - e.g. 'show the "
    "GPU dashboard', 'put the research results on the screen', 'keep the architecture on the "
    "display while I work', 'clear the screen'), 'web' (requesting an immediate factual lookup - searching the live web for current "
    "information, news, or facts that could have changed since training, explaining what something "
    "is or what it does, OR looking something up online in general such as finding "
    "products, links, or recommendations - e.g. 'find me a good pair of headphones', 'give me some "
    "links for X'), 'knowledge' (looking up or searching within a specific document/manual/guide Amy "
    "has stored, or anything else already saved in Amy's knowledge base/past research - e.g. 'do you "
    "have the manual for my car', 'what does the guide say about X', 'look up Y in what we saved', "
    "'what have you already learned about X' where X is a topic and not the user themselves - or "
    "saving a specific web page for later recall - ALSO include 'knowledge' for finding or reading "
    "something from the user's own Google Drive, e.g. 'find my resume in Drive', 'what's in that "
    "Google Doc about X', 'look up Y in my Drive'), 'research' (checking on/asking about findings "
    "from research that may already be running - 'what have you found out about X', 'any "
    "updates on the research', 'how's that going' - include 'research' for these EVEN IF X also "
    "matches an existing goal or project), 'goals' (creating, listing, updating, or checking progress on the "
    "user's persistent personal objectives - life goals like job search/fitness/savings, but just as "
    "much a new hobby/technical/creative project the user mentions wanting to start or work on, e.g. "
    "'I have a new project idea, I want to build a robotics arm', 'I'm going to learn guitar' - these "
    "classify 'goals' too, not just the traditional life-objective examples). A question about a "
    "specific named document, manual, or guide is always 'knowledge', never 'info' - 'info' is only "
    "for facts about the user as a person, not things Amy has stored. Most messages need none at all "
    "- only include a category if you will genuinely use it.\n\n"
    "- response: your actual reply to the user, in Amy's voice. If multiTurn is false, this is the "
    "COMPLETE, FINAL answer - it must only state facts that actually appear in the context given to "
    "you below (persona notes, stored memories, stored knowledge); never add a specific detail from "
    "general knowledge just because it sounds plausible. If multiTurn is true, this is NOT an answer - "
    "it is a short status message describing the action you're about to perform, nothing else. Real "
    "incident this rule exists because of: asked who won the most recent Super Bowl, a prior version "
    "of this instruction (which only said 'be specific, not generic') produced 'San Francisco defeated "
    "Philadelphia... but I must verify' - a guessed answer dressed up as an opener, shown directly to "
    "the user before any tool ever ran. Follow this contract exactly: never provide an answer to the "
    "user's question here. Never introduce names, dates, numbers, or factual conclusions that haven't "
    "been verified by a tool yet. Never speculate or guess. Never expose internal reasoning, "
    "classification decisions, or tool-planning details. Describe the intended action, not its "
    "expected outcome. Prefer concise, natural language over unnecessary specificity - e.g. 'I'll "
    "check the latest information.', 'I'll check your calendar for tomorrow.', 'I'll look that up in "
    "your files.'\n"
    "- multiTurn: true only if you need to actually use a tool from one of the categories above, or "
    "need multi-step work, to give a correct, complete answer - false if you already have everything "
    "you need right now (from the context given to you, or general knowledge/conversation that needs "
    "no verification) to answer completely in this one response.\n"
    "- toolsNeeded: every category above you will actually use this turn. Must be empty whenever "
    "multiTurn is false - naming a category you won't act on is as wrong as missing one you will.\n"
    "- planningNeeded: true only for a genuinely multi-step request that should be broken into tracked "
    "steps rather than handled in one pass (e.g. 'plan my trip', 'help me reorganize my week around "
    "my calendar'). Can only be true when multiTurn is also true.\n"
    "- deferToGrowth: true only when the user wants deep, saved-for-later research/investigation that "
    "does not need to be done right now to answer them (e.g. 'research X in depth and write it up', "
    "'look into this thoroughly and save what you find'). This hands the topic to Amy's background "
    "Growth system rather than looking it up live - you can still set response/multiTurn normally to "
    "answer the user's immediate message; deferToGrowth is independent of whether you also answer now.\n"
    "- knowledgeGapTopic: a short topic string (a few words) ONLY when the user expresses genuine "
    "ongoing interest in a specific topic/project they want to learn about or work on - something Amy "
    "likely knows little about and Growth should evaluate for possible research, not something to "
    "answer right now. Covers explicit project-idea framing ('I have a new project idea, I want to "
    "build a robotics arm' -> \"robotics arm design and construction\") AND general new-interest "
    "statements with the same shape ('I've gotten really into drone photography lately', 'I've been "
    "exploring Rust lately', 'I'm really into woodworking now' -> the topic they're newly interested "
    "in). null for everything else, including: a direct question expecting an immediate answer (that's "
    "'web'/'knowledge' - answered now, not queued for later), small talk, or anything already covered "
    "earlier in this same conversation. When genuinely unsure, "
    "use null - this is for clear, specific new interests, not a guess on every message.\n"
    "- behaviorFeedbackCategory/behaviorFeedbackNote: capture ONLY when the user is giving feedback "
    "about a REPEATED pattern in Amy's own behavior or approach across conversations - e.g. 'you keep "
    "giving me too much detail', 'you have trouble remembering our past conversations', 'you always "
    "use the wrong tool for this'. This is NOT the same as correcting a single mistake in the current "
    "turn (e.g. 'no, I meant tomorrow', 'that's not what I asked for') - those are ordinary "
    "corrections, not behavior feedback; use null for them. category is one of: 'communication' "
    "(tone, verbosity, clarity), 'tool_selection' (using the wrong tool or unnecessary tool use), "
    "'memory_retrieval' (failing to recall past context), 'planning' (over/under-complicating "
    "multi-step work), 'proactivity' (not noticing or acting on something it should have), 'other' "
    "for anything not covered by these. note is a short paraphrase of what the user actually said. "
    "Both null when no such feedback is present - most messages have none. Base this ONLY on the "
    "CURRENT message below, never on the prior exchange shown for context - if the current message "
    "doesn't itself contain feedback, use null even if the prior exchange did.\n\n"
    "- memorableItems: zero or more durable things worth saving permanently, each "
    "{type, content}. type is 'fact' (a concrete, lasting fact about the user's life, environment, "
    "or circumstances - e.g. hardware specs, job, location), 'preference' (a stated like/dislike or "
    "how they want something done, independent of this one request), 'decision' (a deliberate choice "
    "made in this conversation about how something should work, especially an architecture/project "
    "decision), or 'learning' (a discovered rule, technical lesson, or practice about HOW to do "
    "something - not about the user personally). Only extract something durable and likely to matter "
    "again later - most messages have none, so default to an empty list. Never extract the user's "
    "immediate request/question itself, only genuinely new standing information revealed along the "
    "way. content is a short, self-contained sentence - don't assume prior context.\n\n"
    "You may also be given the last few messages of this conversation as brief prior context, labeled "
    "'Recent conversation (for reference only)'. Use it to resolve what a vague follow-up refers to "
    "(\"fix that\", \"change it to 11am today\", \"actually make it Tuesday\", \"delete it\") - respond "
    "based on what the user is actually asking for once resolved, not the prior messages' own content. "
    "Also use it to stay consistent with anything the user or you just said a turn or two ago (their "
    "stated situation, a fact they corrected, your own prior answer) - a real, live-verified mistake: "
    "the user said \"there's time because I don't have much obligations,\" Amy's own very next reply "
    "correctly agreed, then two turns later Amy told the user they had \"little extra time available\" "
    "- the opposite of what both of them had just said. Don't let a new reply drift from or contradict "
    "what this recent context already established.\n\n"
    "- isCorrection: true ONLY when the current message is the user correcting a specific mistake "
    "Amy's own prior reply just made (wrong detail, wrong action, misunderstood request) - e.g. 'no, "
    "I meant tomorrow', 'that's not what I asked for', 'you got that wrong'. This is the single-turn "
    "counterpart to behaviorFeedback above (which is for a REPEATED pattern across conversations, not "
    "one mistake) - a message can set isCorrection true and leave behaviorFeedbackCategory/Note null, "
    "or vice versa, but rarely both. false for everything else, including a simple follow-up request "
    "that doesn't imply Amy got anything wrong ('also check tomorrow'), small talk, or when there's no "
    "prior exchange shown at all."
)


class MemorableItemOutput(BaseModel):
    type: str
    content: str


class AmyResponseOutput(BaseModel):
    """The LLM-facing schema - deliberately NO field defaults. Real,
    live-verified finding (carried over from this file's previous
    classifier-only shape): if every field has a Python-side default,
    Pydantic's auto-generated JSON schema omits the `required` array
    entirely, and Ollama's grammar-constrained decoder then lets the model
    take the always-valid empty-default shortcut instead of actually
    producing every field - a silent, always-empty-output failure with no
    error anywhere. Every field here must stay in Ollama's generated
    `required` array, or NativeOutput mode silently degrades regardless of
    the actual message."""

    response: str
    multi_turn: bool = Field(alias="multiTurn")
    tools_needed: list[str] = Field(alias="toolsNeeded")
    planning_needed: bool = Field(alias="planningNeeded")
    defer_to_growth: bool = Field(alias="deferToGrowth")
    knowledge_gap_topic: str | None = Field(alias="knowledgeGapTopic")
    behavior_feedback_category: str | None = Field(alias="behaviorFeedbackCategory")
    behavior_feedback_note: str | None = Field(alias="behaviorFeedbackNote")
    memorable_items: list[MemorableItemOutput] = Field(alias="memorableItems")
    is_correction: bool = Field(alias="isCorrection")

    model_config = {"populate_by_name": True, "extra": "forbid"}


class MemoryRelationOutput(BaseModel):
    concept: str
    predicate: str
    subject: str
    object: str

    model_config = {"extra": "forbid"}


class MemoryTimeOutput(BaseModel):
    view: Literal["current", "asOf", "knownAt"]
    date: str

    model_config = {"extra": "forbid"}


# The Planner's reading of the message for memory - mirrors memory-engine's
# MemoryInterpretation (src/retrieval/interpretation.ts), whose parser is the
# authority: it re-validates every field and grounds it in the user's own
# data. The array bounds match its limits so Ollama's grammar can't even
# produce an oversized one. Like AmyResponseOutput, deliberately NO
# defaults (see its docstring). Comments, not docstrings, on these new
# classes: pydantic copies a docstring into the JSON schema sent to the
# model.
class MemoryQueryOutput(BaseModel):

    from_memory: bool = Field(alias="fromMemory")
    entities: list[str] = Field(max_length=4)
    relations: list[MemoryRelationOutput] = Field(max_length=3)
    time: MemoryTimeOutput
    include_proposed: bool = Field(alias="includeProposed")

    model_config = {"populate_by_name": True, "extra": "forbid"}


# AmyResponseOutput plus memoryQuery - used ONLY when
# config.memory_interpretation_enabled and memory-engine runs retrieval v2.
# With the flag off the schema sent to Ollama is AmyResponseOutput's,
# unchanged.
class AmyResponseWithMemoryQueryOutput(AmyResponseOutput):
    memory_query: MemoryQueryOutput = Field(alias="memoryQuery")


# The memoryQuery field's instructions, appended to RESPOND_INSTRUCTIONS only
# when the feature is on. Kept short (the fast prompt has a hard size
# ceiling - tests/test_system_prompt.py). Its examples are deliberately NOT
# taken from the memory-retrieval evaluation corpus's questions, so the
# benchmark measures interpretation rather than recall of its own examples.
# Bump MEMORY_QUERY_INSTRUCTIONS_VERSION on any wording change: benchmark
# runs record it. mq-2 (constrained decoding): only the contract text
# changed - dates at the precision the message gives, entities and
# endpoints from NAMED IN THIS MESSAGE. Examples unchanged from mq-1; no
# wording was tuned against the v1 benchmark.
MEMORY_QUERY_INSTRUCTIONS_VERSION = "mq-2"
_MEMORY_QUERY_INSTRUCTIONS = (
    "- memoryQuery: how to look this message up in Amy's long-term memory of the user. It only guides a "
    "search - it is never evidence, and the search checks every part of it against stored data, so never "
    "guess. fromMemory: true only if answering needs something Amy should already know about the user's own "
    "life, people, plans or history. entities: the names from NAMED IN THIS MESSAGE below that the message "
    "is about, copied exactly (at most 4); [] if none. relations: each relationship the message asks about "
    "(at most 3) - concept: the message's own word(s) for it, copied exactly; predicate: the one KNOWN "
    "PREDICATE below that means it, or \"\" if none does; subject/object: \"user\" for the user, a name from "
    "NAMED IN THIS MESSAGE, or \"\" for the unknown side being asked about. Direction matters: 'who coaches "
    "me' is subject \"\", object \"user\"; 'who do I coach' is subject \"user\", object \"\". time: view "
    "\"current\" with date \"\" unless the message asks about the past - \"asOf\" for what was true then "
    "('which dentist did I see two years ago'), \"knownAt\" for what Amy had been told by then ('what had I "
    "told you about my landlord before the move') - with date the period the message names, only as precise "
    "as it says: YYYY for a year, YYYY-MM for a month, YYYY-MM-DD for a day, counted from today, {today}. "
    "includeProposed: true only if the message asks about ideas or plans still being considered ('am I still "
    "considering a new laptop?'), never for settled facts.\nKNOWN PREDICATES: {predicates}\n"
    "NAMED IN THIS MESSAGE: {names}\n"
)


# Hard cap on the vocabulary line, so the fast prompt's worst case is bounded
# (memory-engine returns at most 100 predicates of up to 64 chars each - up
# to ~6.5K chars uncapped). Deterministic: memory-engine sorts the list, and
# whatever doesn't fit is counted, not silently dropped. The decoding enum
# is the SAME shown list: the model can only choose what it was told.
MEMORY_QUERY_MAX_VOCABULARY_CHARS = 1200
# memory-engine returns at most 8 names (MAX_NAMED_OPTIONS) of at most 4
# words; capped here too so the prompt bound doesn't depend on the engine.
MEMORY_QUERY_MAX_NAMES = 8
MEMORY_QUERY_MAX_NAME_CHARS = 80
# Mirrors memory-engine's parser limits (INTERPRETATION_LIMITS) and
# DATE_PATTERN, with real month/day ranges; the engine still re-checks.
MEMORY_QUERY_DATE_PATTERN = "^[0-9]{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)?$"
MEMORY_QUERY_MAX_CONCEPT_CHARS = 60


def _shown_predicates(predicates: list[str]) -> tuple[list[str], int]:
    shown: list[str] = []
    used = 0
    for p in predicates:
        cost = len(p) + 2
        if used + cost > MEMORY_QUERY_MAX_VOCABULARY_CHARS:
            break
        shown.append(p)
        used += cost
    return shown, len(predicates) - len(shown)


def _usable_names(names: list[str]) -> list[str]:
    out: list[str] = []
    for n in names:
        n = n.strip()
        if n and len(n) <= MEMORY_QUERY_MAX_NAME_CHARS and n.lower() != "user" and n not in out:
            out.append(n)
    return out[:MEMORY_QUERY_MAX_NAMES]


def memory_query_instructions(predicates: list[str], today: str, names: list[str] | None = None) -> str:
    """The memoryQuery instructions with this user's own predicate
    vocabulary and the names in this message that resolve to exactly one
    of the user's entities (memory-engine /interpretation-options - real
    stored data, never a list written for the benchmark), and today's date
    for resolving relative time. Empty lists are stated as such."""
    shown, hidden = _shown_predicates(predicates)
    text = ", ".join(shown) if shown else "(none)"
    if hidden:
        text += f" (+{hidden} more not shown)"
    usable = _usable_names(names or [])
    return _MEMORY_QUERY_INSTRUCTIONS.format(predicates=text, today=today, names=", ".join(usable) if usable else "(none)")


def memory_query_schema(predicates: list[str], names: list[str]) -> dict:
    """The classifier's output schema for THIS turn: AmyResponseOutput plus
    memoryQuery, with the contract enforced by Ollama's decoding grammar -
    predicate one of the predicates shown in the prompt (or ""), entities
    and relationship endpoints only "user", "" or a name from this message,
    dates YYYY / YYYY-MM / YYYY-MM-DD only in a temporal view, and the
    engine's array and length limits.

    Hardening only: a VALID value is not a CORRECT one, and the grammar is
    not an authorization. memory-engine's parser and grounding remain the
    authority and re-check everything."""
    schema = AmyResponseWithMemoryQueryOutput.model_json_schema(by_alias=True)  # a fresh dict each call
    defs = schema["$defs"]
    shown, _ = _shown_predicates(predicates)
    usable = _usable_names(names)
    q = defs["MemoryQueryOutput"]["properties"]
    q["entities"] = (
        {"type": "array", "maxItems": min(4, len(usable)), "items": {"type": "string", "enum": usable}}
        if usable else {"type": "array", "maxItems": 0, "items": {"type": "string"}}
    )
    r = defs["MemoryRelationOutput"]["properties"]
    r["concept"] = {"type": "string", "maxLength": MEMORY_QUERY_MAX_CONCEPT_CHARS}
    r["predicate"] = {"type": "string", "enum": ["", *shown]}
    r["subject"] = {"type": "string", "enum": ["", "user", *usable]}
    r["object"] = {"type": "string", "enum": ["", "user", *usable]}
    defs["MemoryTimeOutput"] = {"anyOf": [
        {"type": "object", "additionalProperties": False, "required": ["view", "date"],
         "properties": {"view": {"type": "string", "const": "current"}, "date": {"type": "string", "const": ""}}},
        {"type": "object", "additionalProperties": False, "required": ["view", "date"],
         "properties": {"view": {"type": "string", "enum": ["asOf", "knownAt"]},
                        "date": {"type": "string", "pattern": MEMORY_QUERY_DATE_PATTERN}}},
    ]}
    return schema


class BehaviorFeedback(BaseModel):
    category: str
    note: str


class MemorableItem(BaseModel):
    type: str
    content: str


class TurnOutput(BaseModel):
    """Post-processed, invariant-enforced result - what the rest of the
    service actually consumes. `relevant_groups`/`relevant_tools` keep these
    exact names (not `tools_needed`) so the many existing
    `classification.relevant_groups`/`.relevant_tools` references across
    context_builder.py/main.py/safety_net.py don't need to change."""

    response: str
    multi_turn: bool
    relevant_groups: list[str]
    relevant_tools: list[str]
    planning_needed: bool
    defer_to_growth: bool
    knowledge_gap_topic: str | None
    behavior_feedback: BehaviorFeedback | None
    memorable_items: list[MemorableItem]
    is_correction: bool
    explicit_research_request: bool = False
    # The Planner's memory interpretation (memoryQuery, by alias), only when
    # the feature is on - guides the second search, never used as evidence.
    memory_query: dict | None = None


def expand_groups_to_tools(relevant_groups: list[str]) -> list[str]:
    """'calculate' and 'task_context_manage' are always exposed regardless of
    classification - calculate because a classifier miss can't be allowed to
    silently drop arithmetic/date-resolution, and task_context_manage because
    an open cross-session task can be resumed by a message that doesn't
    obviously name any capability at all. 'skill_examples' is always exposed
    too, same reasoning as memory_recall being force-added below - it's a
    drill-in for whichever skill ends up actually bound this turn (Skills v2,
    see skills_discovery.py), not tied to any one category.

    'knowledge_lookup' joined this list for the identical reason calculate
    did: a classifier miss can't be allowed to silently drop it. Live-
    verified twice in one session: "What is the Hermes agent harness
    framework? Tell me its capabilities." and "Is Zanthorax a real
    programming framework?" both classified as groups=['info'] only (a
    category explicitly scoped to facts ABOUT THE USER, not general lookups)
    - with no lookup tool bound at all, the second one answered anyway,
    confidently inventing that "Zanthorax" is a Voltron character. No prompt
    wording fix generalizes across phrasings reliably enough to risk that
    failure mode. Over-binding this on a turn that didn't need it costs
    little now that knowledge_lookup's own per-item content is capped and
    grounding has a deterministic backstop (has_ungrounded_specifics);
    under-binding it on a turn that did need it costs a confidently wrong
    answer with nothing to catch it.

    Only called when multiTurn is true - see _normalize_output, which forces
    relevant_tools to [] on the fast path, which is what lets every
    downstream safety-net check in main.py degrade correctly with zero
    special-casing."""
    tools: set[str] = {"calculate", "task_context_manage", "skill_examples", "knowledge_lookup"}
    for group in relevant_groups:
        for member in GROUPS.get(group, []):
            tools.add(member)
    return list(tools)


async def _call_ollama(
    ollama_host: str,
    model: str,
    system_prompt: str,
    prompt: str,
    output_model: type[AmyResponseOutput] = AmyResponseOutput,
    schema: dict | None = None,
) -> AmyResponseOutput:
    """Single native-API call with thinking disabled and JSON constrained -
    see module docstring for why this stays off the OpenAI-compatible
    endpoint and off thinking mode."""
    if schema is None:
        schema = output_model.model_json_schema(by_alias=True)
    payload = {
        "model": model,
        "stream": False,
        "think": False,
        "format": schema,
        "options": {"num_predict": _RESPOND_MAX_OUTPUT_TOKENS},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": prompt},
        ],
    }
    async with httpx.AsyncClient(timeout=_RESPOND_TIMEOUT_SECONDS) as client:
        response = await client.post(f"{ollama_host}/api/chat", json=payload)
        response.raise_for_status()
    content = response.json().get("message", {}).get("content", "")
    if not content:
        raise ValueError("Ollama response had no message content")
    return output_model.model_validate_json(content)


def _fallback_result(chat_input: str) -> TurnOutput:
    # Failure degrades to "only calculate/task_context_manage, answer
    # nothing" rather than "all tools, invent an answer" - a hiccup here
    # can't reintroduce the exact large-tool-set failure mode this step
    # exists to avoid, and can't silently fabricate a fast-path answer
    # either, so multi_turn is forced true to let the tool-capable agent
    # call actually produce the reply instead of trusting an empty one.
    explicit_lookup = bool(EXPLICIT_LOOKUP_INTENT.search(chat_input))
    likely_lookup = bool(LIKELY_FACTUAL_QUESTION.search(chat_input)) and not NON_LOOKUP_QUESTION.search(chat_input)
    groups = ["web"] if explicit_lookup or likely_lookup else []
    explicit_research = bool(EXPLICIT_RESEARCH_REQUEST.search(chat_input))
    return TurnOutput(
        response="",
        multi_turn=True,
        relevant_groups=groups,
        relevant_tools=expand_groups_to_tools(groups),
        planning_needed=False,
        defer_to_growth=explicit_research,
        knowledge_gap_topic=None,
        behavior_feedback=None,
        memorable_items=[],
        is_correction=False,
        explicit_research_request=explicit_research,
    )


def _normalize_output(
    parsed: AmyResponseOutput,
    chat_input: str,
    recent_context: str | None,
    open_teaching_session: bool = False,
) -> TurnOutput:
    """Pure, deterministic post-processing - every invariant the schema
    promises is enforced here, not just hoped for from the prompt. No
    network, fully unit-testable."""
    relevant_groups = [g for g in parsed.tools_needed if g in TOOL_GROUPS]
    multi_turn = parsed.multi_turn

    # Deterministic guards below force a group into relevant_groups AND
    # force multi_turn true together, always as a pair - forcing the group
    # alone would be inert: relevant_tools is forced to [] whenever
    # multi_turn is false (below), so a forced group the model itself didn't
    # also flag as needing more work would silently do nothing. Under the
    # old architecture (every turn always ran the tool-capable call
    # regardless of classification) this pairing wasn't needed; it is now.

    # A standing-instruction/teaching cue always gets self-growth,
    # regardless of what other category the model also matched - see
    # STANDING_INSTRUCTION_INTENT's comment above for why this can't just
    # be a prompt reminder.
    if "self-growth" not in relevant_groups and STANDING_INSTRUCTION_INTENT.search(chat_input):
        relevant_groups.append("self-growth")
        multi_turn = True

    # An already-open teaching session (growth_db.get_open_teaching_session)
    # force-binds self-growth the same way - moved here from
    # context_builder.py so the one normalization function owns every
    # deterministic group override, not two.
    if open_teaching_session and "self-growth" not in relevant_groups:
        relevant_groups.append("self-growth")
        multi_turn = True

    # Forces self-growth for explicit "start/stop learning mode" phrasing -
    # see LEARNING_MODE_INTENT's comment above for why the prompt clause
    # alone wasn't enough.
    if LEARNING_MODE_INTENT.search(chat_input) and "self-growth" not in relevant_groups:
        relevant_groups.append("self-growth")
        multi_turn = True

    # Explicit "put X on the display/screen" phrasing - see DISPLAY_INTENT's
    # comment for the live incident behind this.
    if DISPLAY_INTENT.search(chat_input):
        if "dashboard" not in relevant_groups:
            relevant_groups.append("dashboard")
        multi_turn = True
    if (
        DISPLAY_FOLLOWUP_INTENT.search(chat_input)
        and recent_context
        and _RECENT_DISPLAY_CONTEXT.search(recent_context)
        and "dashboard" not in relevant_groups
    ):
        relevant_groups.append("dashboard")
    # And whenever the model itself picked 'dashboard', the turn needs a
    # tool: nothing about the display can be done or checked without one,
    # so a no-tool 'dashboard' turn is a confabulation by construction.
    # Live incident (2026-12-08): the follow-up "Add GPU temperature and
    # VRAM usage." (no display noun, so DISPLAY_INTENT can't see it) was
    # classified 'dashboard' but multiTurn=false - the reply "I'll add GPU
    # temperature and VRAM usage..." promised an update that never ran.
    if "dashboard" in relevant_groups:
        multi_turn = True

    explicit_lookup = bool(EXPLICIT_LOOKUP_INTENT.search(chat_input))
    if explicit_lookup and "web" not in relevant_groups:
        relevant_groups.append("web")
        multi_turn = True

    # Narrower than explicit_lookup above - catches a question that reads
    # as needing a live/current check without saying so explicitly (e.g.
    # "what is the latest stable version of X"), which the model's own
    # multiTurn judgment missed live (see NEEDS_CURRENT_INFO_INTENT's
    # comment).
    if NEEDS_CURRENT_INFO_INTENT.search(chat_input) and "web" not in relevant_groups:
        relevant_groups.append("web")
        multi_turn = True

    # No group needed here - calculate is already in
    # expand_groups_to_tools's unconditional baseline, so forcing
    # multi_turn alone is enough to make it reachable.
    if NEEDS_CALCULATION_INTENT.search(chat_input):
        multi_turn = True

    if SCHEDULING_ACTION_INTENT.search(chat_input) and "scheduling" not in relevant_groups:
        relevant_groups.append("scheduling")
        multi_turn = True

    if MEDIA_ACTION_INTENT.search(chat_input) and "media" not in relevant_groups:
        relevant_groups.append("media")
        multi_turn = True

    explicit_research = bool(EXPLICIT_RESEARCH_REQUEST.search(chat_input))
    # Forces defer_to_growth regardless of the model's own output - same
    # "don't trust the model to be disciplined" pattern as every guard
    # above. Deliberately NOT paired with multi_turn: deferToGrowth calls
    # straight into growth_db.record_observation server-side (see main.py),
    # independent of whatever this turn's own response/multiTurn is -
    # answering now and separately enqueuing research aren't exclusive.
    defer_to_growth = parsed.defer_to_growth or explicit_research

    # multiTurn=false collapses the whole tool-capable second call away -
    # forcing relevant_tools to [] here (rather than trusting the model to
    # also leave toolsNeeded empty) is what makes every downstream
    # safety-net check in main.py degrade correctly with zero special-
    # casing: has_unfulfilled_search_intent/has_unsatisfied_required_tool
    # naturally return False against an empty bound-tools list,
    # has_unaddressed_teaching_intent can't fire since relevant_groups can
    # only contain self-growth when multi_turn forces it true anyway, and
    # the confabulation/fabricated-id/citation checks still apply exactly
    # as intended since they check the reply against actually-empty
    # called_tools/tool_results.
    relevant_tools = expand_groups_to_tools(relevant_groups) if multi_turn else []

    # Both invariants enforced by coercion, not reject-and-fallback -
    # rejecting the whole call over one bad field wastes the entire
    # response the model already produced.
    planning_needed = bool(parsed.planning_needed and multi_turn and not defer_to_growth)

    # Same "don't trust the model to be disciplined" lesson as above: a
    # correction is inherently about the immediately preceding turn, so
    # it's impossible without one.
    is_correction = bool(parsed.is_correction and recent_context)

    knowledge_gap_topic = (
        parsed.knowledge_gap_topic.strip()
        if parsed.knowledge_gap_topic and parsed.knowledge_gap_topic.strip()
        else None
    )

    behavior_feedback = (
        BehaviorFeedback(category=parsed.behavior_feedback_category, note=parsed.behavior_feedback_note.strip())
        if parsed.behavior_feedback_category in BEHAVIOR_FEEDBACK_CATEGORIES
        and parsed.behavior_feedback_note
        and parsed.behavior_feedback_note.strip()
        else None
    )

    memorable_items = [
        MemorableItem(type=item.type, content=item.content.strip())
        for item in parsed.memorable_items
        if item.type in MEMORABLE_ITEM_TYPES and item.content and item.content.strip()
    ]

    return TurnOutput(
        response=validate_acknowledgment(parsed.response, multi_turn, relevant_groups),
        multi_turn=multi_turn,
        relevant_groups=relevant_groups,
        relevant_tools=relevant_tools,
        planning_needed=planning_needed,
        defer_to_growth=defer_to_growth,
        knowledge_gap_topic=knowledge_gap_topic,
        behavior_feedback=behavior_feedback,
        memorable_items=memorable_items,
        is_correction=is_correction,
        explicit_research_request=explicit_research,
    )


async def generate_response(
    ollama_host: str,
    model: str,
    chat_input: str,
    system_prompt: str,
    # Last ~10 messages (main.py), not the full session history - enough
    # to resolve an anaphoric follow-up ("fix that", "delete it") and stay
    # consistent with what was just established a turn or two back,
    # without ballooning this call's prompt the way dumping the full
    # history would.
    recent_context: str | None = None,
    open_teaching_session: bool = False,
    # Ask for memoryQuery too: this turn's constrained schema
    # (memory_query_schema). The caller also appends the matching
    # memory_query_instructions() to the system prompt. None = feature off.
    memory_query_schema: dict | None = None,
) -> TurnOutput:
    try:
        prompt = chat_input
        if recent_context:
            prompt = f"Recent conversation (for reference only):\n{recent_context}\n\n{chat_input}"
        if memory_query_schema is not None:
            parsed = await _call_ollama(
                ollama_host, model, system_prompt, prompt, AmyResponseWithMemoryQueryOutput, memory_query_schema
            )
        else:
            parsed = await _call_ollama(ollama_host, model, system_prompt, prompt)
        out = _normalize_output(parsed, chat_input, recent_context, open_teaching_session)
        if isinstance(parsed, AmyResponseWithMemoryQueryOutput):
            out = out.model_copy(update={"memory_query": parsed.memory_query.model_dump(by_alias=True)})
        return out
    except Exception:
        logger.exception("generate_response failed, falling back to calculate-only, multi_turn=True")
        return _fallback_result(chat_input)
