import asyncio

import pytest

from src import research_submission
from src.config import TEST_USER_ID, load_config
from src.research_submission import SubmissionState

CONFIG = load_config({"POSTGRES_PASSWORD": "x"})


class _FakeGrowth:
    def __init__(self, existing_id=None, recorded_id=7, lookup_raises=False):
        self.existing_id = existing_id
        self.recorded_id = recorded_id
        self.lookup_raises = lookup_raises
        self.recorded = []
        self.promoted = []

    async def find_open_opportunity_id(self, config, summary):
        if self.lookup_raises:
            raise RuntimeError("db down")
        return self.existing_id

    async def record_observation(self, config, user_id, source, summary, evidence, **kwargs):
        self.recorded.append((user_id, source, summary, kwargs))
        return self.recorded_id

    async def promote_observation_opportunity(self, config, opportunity_id):
        self.promoted.append(opportunity_id)


@pytest.fixture
def growth(monkeypatch):
    fake = _FakeGrowth()
    for name in ("find_open_opportunity_id", "record_observation", "promote_observation_opportunity"):
        monkeypatch.setattr(research_submission.growth_db, name, getattr(fake, name))
    return fake


async def _submit(user_id="user-1", text="Submit a research request about dark matter."):
    state = await research_submission.submit(CONFIG, user_id, text, {"chatInput": text}, "session-1")
    await asyncio.sleep(0)
    return state


async def test_new_request_is_recorded_before_returning_and_promoted_in_background(growth):
    assert await _submit() is SubmissionState.RECORDED_NEW
    assert growth.recorded == [
        ("user-1", "explicit_research_request", "Submit a research request about dark matter.",
         {"session_id": "session-1", "category": "knowledge", "auto_promote": False})
    ]
    assert growth.promoted == [7]


async def test_request_matching_an_existing_opportunity_is_reported_as_already_with_growth(growth):
    growth.existing_id = 7
    assert await _submit() is SubmissionState.RECORDED_EXISTING


async def test_different_existing_opportunity_does_not_count_as_already_known(growth):
    growth.existing_id = 3
    assert await _submit() is SubmissionState.RECORDED_NEW


async def test_failed_recording_is_reported_as_failed_and_not_promoted(growth):
    growth.recorded_id = None
    assert await _submit() is SubmissionState.FAILED
    assert growth.promoted == []


async def test_lookup_failure_still_records_and_reports_new(growth):
    growth.lookup_raises = True
    assert await _submit() is SubmissionState.RECORDED_NEW
    assert len(growth.recorded) == 1


@pytest.mark.parametrize("user_id", [TEST_USER_ID, ""])
async def test_test_user_is_not_recorded_and_not_reported_as_a_failure(growth, user_id):
    assert await _submit(user_id=user_id) is SubmissionState.NOT_RECORDED_TEST_USER
    assert growth.recorded == []
    assert research_submission.acknowledgment(SubmissionState.NOT_RECORDED_TEST_USER) is None


def test_each_recorded_state_has_its_own_acknowledgment():
    acks = {s: research_submission.acknowledgment(s) for s in SubmissionState}
    assert "handed this to Growth" in acks[SubmissionState.RECORDED_NEW]
    assert "isn't queued yet" in acks[SubmissionState.RECORDED_NEW]
    assert "already has this research request" in acks[SubmissionState.RECORDED_EXISTING]
    assert "couldn't hand this to Growth" in acks[SubmissionState.FAILED]


@pytest.mark.parametrize("state", [SubmissionState.RECORDED_NEW, SubmissionState.RECORDED_EXISTING])
def test_acknowledgments_never_claim_progress_beyond_recording(state):
    ack = research_submission.acknowledgment(state).lower()
    for claim in ("started", "underway", "researching", "complete", "finished", "is queued", "been queued"):
        if claim == "been queued":
            assert "whether it's been queued" in ack or claim not in ack
        else:
            assert claim not in ack


def test_reply_rule_forbids_progress_claims_and_extra_submission_tools():
    rule = research_submission.REPLY_RULE
    for word in ("queued", "started", "underway", "complete"):
        assert word in rule
    assert "Do not call any tool to submit or start it" in rule
