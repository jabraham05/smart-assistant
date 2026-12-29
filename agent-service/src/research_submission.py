"""Explicit research requests (deferToGrowth) and what a reply may truthfully
say about them. The only Growth evidence a turn can have is whether the
request was recorded - proposal, planner brief, queue entry and research all
happen later, sometimes hours later - so a submission reply never reports a
request as queued, started or complete (Checkpoint 3 Target 1B)."""

from __future__ import annotations

import asyncio
import logging
from enum import Enum

from . import growth_db
from .config import Config, is_test_user

logger = logging.getLogger(__name__)


class SubmissionState(str, Enum):
    RECORDED_NEW = "recorded_new"
    RECORDED_EXISTING = "recorded_existing"
    FAILED = "failed"
    # The dedicated test user is never recorded by design - not a failure.
    NOT_RECORDED_TEST_USER = "not_recorded_test_user"


ACKNOWLEDGMENTS: dict[SubmissionState, str] = {
    SubmissionState.RECORDED_NEW: (
        "I've handed this to Growth as a research request. It isn't queued yet - Growth plans it in "
        "the background and adds it to the research queue later."
    ),
    SubmissionState.RECORDED_EXISTING: (
        "Growth already has this research request from earlier. I can't confirm from here whether "
        "it's been queued or researched yet."
    ),
    SubmissionState.FAILED: "I couldn't hand this to Growth as a research request, so nothing was recorded.",
}

REPLY_RULE = (
    "\n\nThis message is a research request, and the system has already handed it to Amy's background "
    "Growth system and will add its own one-sentence status note after your reply. Do not describe the "
    "request's status or progress yourself - never say it is queued, submitted, started, underway, being "
    "researched, or complete, and never say you can't submit research. Do not call any tool to submit or "
    "start it. Reply briefly to the rest of the message, or just acknowledge the topic."
)


def acknowledgment(state: SubmissionState) -> str | None:
    return ACKNOWLEDGMENTS.get(state)


async def submit(
    config: Config,
    user_id: str,
    chat_input: str,
    evidence: dict,
    session_id: str,
) -> SubmissionState:
    """Record the request and wait for the result; promotion and planning
    stay in the background."""
    if is_test_user(user_id):
        return SubmissionState.NOT_RECORDED_TEST_USER
    summary = chat_input[:200]
    try:
        existing_id = await growth_db.find_open_opportunity_id(config, summary)
    except Exception:
        logger.exception("research submission lookup failed for session %s", session_id)
        existing_id = None
    opportunity_id = await growth_db.record_observation(
        config, user_id, "explicit_research_request", summary, evidence,
        session_id=session_id, category="knowledge", auto_promote=False,
    )
    if opportunity_id is None:
        return SubmissionState.FAILED
    asyncio.create_task(growth_db.promote_observation_opportunity(config, opportunity_id))
    if existing_id is not None and existing_id == opportunity_id:
        return SubmissionState.RECORDED_EXISTING
    return SubmissionState.RECORDED_NEW
