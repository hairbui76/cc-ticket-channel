"""Token fixtures contain only synthetic IDs and normalized transcript metadata."""
import io
import json
from datetime import datetime, timezone

from channel import ClaudeTokenTail, transcript_token_events
from statusline import token_status, uses_api_key

SESSION = "fixture-session"
AT = "2026-10-20T12:00:00Z"
CUMULATIVE = {"input": 8, "cached_input": 6, "cache_creation": 4, "output": 2}


def assistant(msg, output, reason="end_turn", *, session=SESSION, sidechain=False, model="claude-sonnet-4-6", at=AT):
    return {"type": "assistant", "sessionId": session, "isSidechain": sidechain, "timestamp": at,
            "message": {"id": msg, "model": model, "stop_reason": reason,
                        "usage": {"input_tokens": 7, "cache_read_input_tokens": 3,
                                  "cache_creation_input_tokens": 2, "output_tokens": output}}}


def jsonl(*rows):
    return "".join(json.dumps(row) + "\n" for row in rows).encode()


def hint(path, session=SESSION, cumulative=None):
    return {"session": session, "path": str(path), "at": AT, "model": "claude-sonnet-4-6",
            "billing": "subscription", "cumulative": cumulative}


def drain(tail):
    events = []
    while batch := tail.batch():
        keys, payload = batch
        events.extend(json.loads(payload)["events"])
        tail.acknowledge(keys)
    return events


def test_parser_waits_for_final_and_uses_latest_usage():
    stream = io.BytesIO(jsonl(assistant("msg_1", 1, None), assistant("msg_1", 2),
                              assistant("msg_1", 9), assistant("msg_2", 4, sidechain=True),
                              assistant("foreign", 99, session="another-session")) + b'{"partial":')
    events = {}
    for offset, event in transcript_token_events(stream, SESSION):
        if event:
            events[event["key"]] = event
    assert offset == len(stream.getvalue()) - len(b'{"partial":')
    assert set(events) == {f"{SESSION}:msg_1", f"{SESSION}:msg_2"}
    assert events[f"{SESSION}:msg_1"] == {"key": f"{SESSION}:msg_1", "at": "2026-10-20T12:00:00.000000+00:00",
                                       "model": "claude-sonnet-4-6", "input": 7, "cached_input": 3, "cache_creation": 2, "output": 9, "reasoning": None}


def test_first_run_uses_end_unless_backfill(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    transcript.write_bytes(jsonl(assistant("historical", 20)))
    state = tmp_path / "state"
    tail = ClaudeTokenTail(state)
    tail.collect(hint(transcript))
    assert tail.batch() is None
    assert json.loads(state.read_text())["sessions"][SESSION]["files"][str(transcript)]["offset"] == transcript.stat().st_size
    backfill = ClaudeTokenTail(tmp_path / "backfill", backfill=True)
    backfill.collect(hint(transcript))
    assert [event["key"] for event in drain(backfill)] == [f"{SESSION}:historical"]


def test_checkpoint_waits_for_success_and_resumes_without_history(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    transcript.write_bytes(jsonl(assistant("historical", 20)))
    state = tmp_path / "state"
    tail = ClaudeTokenTail(state)
    tail.collect(hint(transcript))
    before = state.read_bytes()
    with transcript.open("ab") as file:
        file.write(jsonl(assistant("new", 5)))
    tail.collect(hint(transcript))
    unacknowledged = tail.batch()
    assert unacknowledged
    assert tail.batch() == unacknowledged
    assert state.read_bytes() == before

    resumed = ClaudeTokenTail(state)
    resumed.collect(hint(transcript))
    assert resumed.batch() == unacknowledged
    assert [event["key"] for event in drain(resumed)] == [f"{SESSION}:new"]
    cursor = json.loads(state.read_text())["sessions"][SESSION]["files"][str(transcript)]
    assert cursor["offset"] == transcript.stat().st_size and cursor["last_key"] == f"{SESSION}:new"
    assert cursor["inode"] == [transcript.stat().st_dev, transcript.stat().st_ino]
    next_watch = ClaudeTokenTail(state)
    next_watch.collect(hint(transcript))
    assert next_watch.batch() is None


def test_sidecars_and_own_session_switch(tmp_path):
    first = tmp_path / f"{SESSION}.jsonl"
    first.write_bytes(b"")
    tail = ClaudeTokenTail(tmp_path / "state")
    tail.collect(hint(first))
    sidecar = tmp_path / SESSION / "subagents" / "workers" / "agent-fixture.jsonl"
    sidecar.parent.mkdir(parents=True)
    sidecar.write_bytes(jsonl(assistant("side", 4, sidechain=True)))
    other = tmp_path / "other" / "subagents" / "agent-no.jsonl"
    other.parent.mkdir(parents=True)
    other.write_bytes(jsonl(assistant("unowned", 4, sidechain=True)))
    assert not tail.batch()
    tail.collect(hint(first))
    assert [event["key"] for event in drain(tail)] == [f"{SESSION}:side"]

    changed = tmp_path / "after-clear.jsonl"
    changed.write_bytes(jsonl(assistant("new-first", 8, session="after-clear")))
    tail.collect(hint(changed, "after-clear"))
    assert [event["key"] for event in drain(tail)] == ["after-clear:new-first"]


def test_explicit_cumulative_fallback_sticks_and_sends_deltas(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    state = tmp_path / "state"
    tail = ClaudeTokenTail(state)
    tail.collect(hint(transcript, cumulative=CUMULATIVE))
    assert tail.batch() is None
    tail.collect(hint(transcript, cumulative={**CUMULATIVE, "input": 10, "output": 7}))
    event, = drain(tail)
    assert event["key"] == f"{SESSION}:sl:27"
    assert (event["input"], event["cached_input"], event["cache_creation"], event["output"]) == (2, 0, 0, 5)
    transcript.write_bytes(jsonl(assistant("never-also-transcript", 5)))
    reopened = ClaudeTokenTail(state)
    reopened.collect(hint(transcript, cumulative={**CUMULATIVE, "input": 10, "output": 7}))
    assert reopened.batch() is None
    reopened.collect(hint(transcript, cumulative={**CUMULATIVE, "input": 10, "output": 8}))
    assert [event["key"] for event in drain(reopened)] == [f"{SESSION}:sl:28"]


def test_statusline_does_not_treat_latest_request_as_cumulative(tmp_path):
    data = {"session_id": SESSION, "transcript_path": str(tmp_path / f"{SESSION}.jsonl"),
            "model": {"id": "claude-sonnet-4-6"}, "context_window": {"total_input_tokens": 50, "total_output_tokens": 10}}
    status = token_status(data, False)
    assert status["path"] == data["transcript_path"]
    assert status["session"] == SESSION and status["billing"] == "subscription"
    assert status["cumulative"] is None
    datetime.fromisoformat(status["at"]).astimezone(timezone.utc)
    tail = ClaudeTokenTail(tmp_path / "state")
    tail.collect(status)
    assert tail.batch() is None


def test_billing_checks_only_presence_and_never_runs_the_helper(tmp_path, monkeypatch):
    settings = tmp_path / "settings.json"
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    assert not uses_api_key(settings)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "fixture-not-a-key")
    assert uses_api_key(settings)
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    settings.write_text('{"apiKeyHelper":"fixture-command-not-run"}')
    assert uses_api_key(settings)


def test_queue_caps_at_5000_and_batches_at_500(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    transcript.write_bytes(jsonl(*(assistant(f"msg_{i}", 4) for i in range(5002))))
    warnings = []
    tail = ClaudeTokenTail(tmp_path / "state", backfill=True, warn=warnings.append)
    tail.collect(hint(transcript))
    assert len(tail.pending) == 5000
    assert len(tail.batch()[0]) == 500
    assert warnings == ["token queue full; dropped 2 oldest events"]
    events = drain(tail)
    assert len(events) == 5000 and events[0]["key"] == f"{SESSION}:msg_2"


def test_fallback_keeps_unacknowledged_keys_when_snapshot_changes(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    state = tmp_path / "state"
    tail = ClaudeTokenTail(state)
    tail.collect(hint(transcript, cumulative=CUMULATIVE))
    tail.collect(hint(transcript, cumulative={**CUMULATIVE, "output": 4}))
    first_batch = tail.batch()
    resumed = ClaudeTokenTail(state)
    newest = hint(transcript, cumulative={**CUMULATIVE, "output": 8})
    resumed.collect(newest)
    assert resumed.batch() == first_batch
    assert [event["key"] for event in drain(resumed)] == [f"{SESSION}:sl:22"]
    resumed.collect(newest)
    event, = drain(resumed)
    assert event["key"] == f"{SESSION}:sl:26" and event["output"] == 4


def test_api_cost_deltas_reset_and_retry_independently_of_transcript(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    state = tmp_path / "state"
    original = {**hint(transcript), "billing": "api_key"}
    tail = ClaudeTokenTail(state)
    tail.collect({**original, "cost_usd": 0.1})
    assert tail.batch() is None
    tail.collect({**original, "cost_usd": 0.123456})
    first = tail.batch()
    assert first is not None
    resumed = ClaudeTokenTail(state)
    resumed.collect({**original, "cost_usd": 0.13})
    assert resumed.batch() == first
    assert json.loads(first[1])["cost_source"] == "client"
    event, = drain(resumed)
    assert event["key"] == f"{SESSION}:cost:123456" and event["cost_usd"] == 0.023456
    assert all(event.get(key) is None for key in ("input", "cached_input", "cache_creation", "output"))
    resumed.collect({**original, "cost_usd": 0.01})
    assert resumed.batch() is None
    resumed.collect({**original, "cost_usd": 0.123456})
    event, = drain(resumed)
    assert event["key"] != f"{SESSION}:cost:123456" and event["cost_usd"] == 0.113456
    after_clear = tmp_path / "new-session.jsonl"
    resumed.collect({**hint(after_clear, "new-session"), "billing": "api_key", "cost_usd": 1.5})
    assert resumed.batch() is None


def test_transcript_reports_one_hour_writes_and_never_reports_subscription_spend(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    row = assistant("cache-ttl", 5)
    row["message"]["usage"]["cache_creation"] = {"ephemeral_1h_input_tokens": 1, "ephemeral_5m_input_tokens": 1}
    transcript.write_bytes(jsonl(row))
    subscription = {**hint(transcript), "cost_usd": 99}
    tail = ClaudeTokenTail(tmp_path / "state", backfill=True)
    tail.collect(subscription)
    _, payload = tail.batch()
    assert json.loads(payload)["cost_source"] is None
    event, = drain(tail)
    assert event["cache_creation"] == 2 and event["cache_creation_1h"] == 1
    assert "cost_usd" not in event


def test_api_key_transcript_batch_declares_client_cost_source(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    transcript.write_bytes(jsonl(assistant("before", 3)))
    tail = ClaudeTokenTail(tmp_path / "state", backfill=True)
    tail.collect({**hint(transcript), "billing": "api_key", "cost_usd": 0})
    _, payload = tail.batch()
    assert json.loads(payload)["cost_source"] == "client"
    assert len(drain(tail)) == 1
    assert tail.batch() is None


def test_statusline_reports_cost_only_for_api_key(tmp_path):
    data = {"session_id": SESSION, "cost": {"total_cost_usd": 0.123456},
            "transcript_path": str(tmp_path / f"{SESSION}.jsonl")}
    assert token_status(data, True)["cost_usd"] == 0.123456
    assert token_status(data, False)["cost_usd"] is None
    data["cost"]["total_cost_usd"] = -1
    assert token_status(data, True)["cost_usd"] is None


def test_same_session_resume_at_a_new_path_preserves_the_no_backfill_boundary(tmp_path):
    original = tmp_path / f"{SESSION}.jsonl"
    original.write_bytes(jsonl(assistant("history", 1)))
    state = tmp_path / "state"
    ClaudeTokenTail(state).collect(hint(original))
    relocated = tmp_path / "resumed" / original.name
    relocated.parent.mkdir()
    relocated.write_bytes(original.read_bytes() + jsonl(assistant("after-resume", 2)))
    resumed = ClaudeTokenTail(state)
    resumed.collect(hint(relocated))
    assert [event["key"] for event in drain(resumed)] == [f"{SESSION}:after-resume"]


def test_cost_event_uses_handoff_model_and_switches_mid_session_keeping_key(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    transcript.write_bytes(jsonl(assistant("m1", 3, model="claude-sonnet-4-6")))
    tail = ClaudeTokenTail(tmp_path / "state")
    # Baseline with sonnet.
    tail.collect({**hint(transcript), "billing": "api_key", "model": "claude-sonnet-4-6", "cost_usd": 0.1})
    assert tail.batch() is None
    # Cost delta gets the handoff model and keeps the <session>:cost:<marker> key unchanged.
    tail.collect({**hint(transcript), "billing": "api_key", "model": "claude-sonnet-4-6", "cost_usd": 0.15})
    event, = drain(tail)
    assert event["key"] == f"{SESSION}:cost:150000"
    assert event["model"] == "claude-sonnet-4-6"
    assert event["cost_usd"] == 0.05
    # Mid-session switch in the handoff: the observed delta goes to the new current model.
    tail.collect({**hint(transcript), "billing": "api_key", "model": "claude-opus-4-6", "cost_usd": 0.4})
    event, = drain(tail)
    assert event["key"] == f"{SESSION}:cost:400000"
    assert event["model"] == "claude-opus-4-6"
    assert event["cost_usd"] == 0.25


def test_cost_event_falls_back_to_last_transcript_model_when_handoff_has_none(tmp_path):
    transcript = tmp_path / f"{SESSION}.jsonl"
    transcript.write_bytes(jsonl(assistant("before", 2, model="claude-sonnet-4-6", at="2026-10-20T12:00:00Z")))
    state = tmp_path / "state"
    tail = ClaudeTokenTail(state)
    no_model = {**hint(transcript), "billing": "api_key", "model": None}
    # First run skips historical tokens, yet still falls back to the transcript tail's last assistant model.
    tail.collect({**no_model, "cost_usd": 0.1})
    tail.collect({**no_model, "cost_usd": 0.12})
    event, = drain(tail)
    assert event["key"] == f"{SESSION}:cost:120000"
    assert event["model"] == "claude-sonnet-4-6"
    assert event["cost_usd"] == 0.02
    # A newer assistant message switches the model in the transcript tail (scanned before cost).
    with transcript.open("ab") as file:
        file.write(jsonl(assistant("switched", 5, model="claude-opus-4-6", at="2026-10-20T12:01:00Z")))
    tail.collect({**no_model, "cost_usd": 0.2})
    events = drain(tail)
    cost_event = next(e for e in events if e["key"] == f"{SESSION}:cost:200000")
    assert cost_event["model"] == "claude-opus-4-6"
    assert cost_event["cost_usd"] == 0.08
    # Persisted last_model survives a watcher restart before any new transcript lines arrive.
    reopened = ClaudeTokenTail(state)
    reopened.collect({**no_model, "cost_usd": 0.25})
    event, = drain(reopened)
    assert event["key"] == f"{SESSION}:cost:250000"
    assert event["model"] == "claude-opus-4-6"


def test_cost_event_keeps_null_model_when_neither_handoff_nor_transcript_has_one(tmp_path):
    missing = tmp_path / f"{SESSION}.jsonl"
    tail = ClaudeTokenTail(tmp_path / "state")
    no_model = {**hint(missing), "billing": "api_key", "model": None}
    tail.collect({**no_model, "cost_usd": 0.1})
    tail.collect({**no_model, "cost_usd": 0.123456})
    event, = drain(tail)
    assert event["key"] == f"{SESSION}:cost:123456"
    assert event["model"] is None
    assert event["cost_usd"] == 0.023456
    # A transcript containing only another session's rows or an assistant message without a model still gives None.
    other_session = tmp_path / "empty-model.jsonl"
    other_session.write_bytes(jsonl(
        assistant("foreign", 4, session="someone-else", model="claude-opus-4-6"),
        assistant("nomodel", 4, session="empty-model", model=None),
    ))
    tail.collect({**hint(other_session, "empty-model"), "billing": "api_key", "model": None, "cost_usd": 0.1})
    tail.collect({**hint(other_session, "empty-model"), "billing": "api_key", "model": None, "cost_usd": 0.2})
    events = drain(tail)
    cost_event = next(e for e in events if e["key"] == "empty-model:cost:200000")
    assert cost_event["model"] is None


def test_goal15_guidance_goes_to_the_right_role():
    # The word-for-word parity with ts/mcp.ts is asserted in ts/channel.test.ts; here only the placement.
    from channel import CONTINUE_POLICY, FILES_POLICY, SELF_REVIEW_POLICY, channel_instructions
    for code_mode in (False, True):
        coordinator = channel_instructions("A", "coordinator", "A", code_mode)
        worker = channel_instructions("B", "worker", "A", code_mode)
        assert CONTINUE_POLICY in coordinator and SELF_REVIEW_POLICY not in coordinator
        assert SELF_REVIEW_POLICY in worker and CONTINUE_POLICY not in worker
        assert FILES_POLICY in worker and FILES_POLICY not in coordinator
    assert "continue_of: <the original ticket id>" in CONTINUE_POLICY
    assert "a review-fix ticket changes code and does not" in SELF_REVIEW_POLICY


def test_goal19_message_ticket_and_owner_rules():
    from channel import OWNER_POLICY, TOOLS, channel_instructions, notification_params
    roles, spec = TOOLS["message_ticket"]
    assert roles == "coordinator"
    assert spec.description.startswith("Steer a running ticket; use for trims and time warnings.")
    assert spec.inputSchema["required"] == ["ticket_id", "body"]
    assert spec.inputSchema["properties"]["body"]["maxLength"] == 12000
    for code_mode in (False, True):
        coordinator = channel_instructions("A", "coordinator", "A", code_mode)
        worker = channel_instructions("B", "worker", "A", code_mode)
        assert OWNER_POLICY in coordinator and OWNER_POLICY not in worker
    # The worker's channel names who sent the chat: the operator, or the coordinator (message_ticket).
    event = {"kind": "message", "body": "trim it", "ticket_id": "t1", "message_id": 7, "peer": "B"}
    assert notification_params({**event, "sender": "operator"}, "B", False)["content"].startswith(
        'Operator message about ticket "t1": "trim it"')
    steer = notification_params({**event, "sender": "master"}, "B", False)
    assert steer["content"] == 'Coordinator "master" message about ticket "t1": "trim it" \u2014 act on it within the ticket scope'
    assert steer["meta"]["sender"] == "master"


def test_assign_task_schema_takes_repo_and_still_rejects_unknown_keys():
    import jsonschema
    from channel import TOOLS
    schema = TOOLS["assign_task"][1].inputSchema
    base = {"id": "t-1", "worker": "B", "body": "x"}
    jsonschema.validate({**base, "paths": ["src/**"], "repo": "o/n"}, schema)
    for bad in ({**base, "repo": ""}, {**base, "repo": "x" * 401}, {**base, "unknown": 1}):
        try:
            jsonschema.validate(bad, schema)
        except jsonschema.ValidationError:
            continue
        raise AssertionError(f"accepted {sorted(bad)}")
