# SPDX-License-Identifier: Apache-2.0
"""The local model queue view that Runtime reads while turns run (local model queue design, queue view)."""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.serving.log import LOGGER
from llmrouter_manager.upstreams.local_slots import LocalSlots

from .support import COMPLETION, LOCAL_SETTINGS, LOCAL_URL, P, SLOW, app, chat, configure, error_code, upstream_mock

QUEUE = f"{P}/local-queue"


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        router.post(f"{LOCAL_URL}/chat/completions", name="local_chat").respond(json=COMPLETION)
        yield router


def _gate(mock: respx.MockRouter) -> tuple[threading.Event, threading.Event]:
    """The local chat answers only after ``release`` is set; ``reached`` is set by the first call."""
    reached, release = threading.Event(), threading.Event()

    async def answer(_request: httpx.Request) -> httpx.Response:
        reached.set()
        while not release.is_set():
            await asyncio.sleep(0.01)
        return httpx.Response(200, json=COMPLETION)

    mock["local_chat"].side_effect = answer
    return reached, release


def _call(name: str, agent: str = "superclaw-default") -> dict[str, Any]:
    """One logical model call: its retries carry the same session, message and agent headers."""
    return {"headers": {"superclaw-session": f"ses-{name}", "x-opencode-message-id": f"msg-{name}",
                        "superclaw-agent": agent},
            "messages": [{"role": "user", "content": name}]}


def _queue(c: TestClient) -> dict[str, Any]:
    response = c.get(QUEUE)
    assert response.status_code == 200
    body: dict[str, Any] = response.json()
    return body


def _until(c: TestClient, predicate: Any) -> dict[str, Any]:
    deadline = time.monotonic() + 10
    while True:
        view = _queue(c)
        if predicate(view) or time.monotonic() > deadline:
            return view
        time.sleep(0.02)


def _entries(view: dict[str, Any]) -> list[tuple[str, str, int, bool]]:
    return [(e["session_id"], e["agent"], e["position"], e["away"]) for e in view["waiting"]]


def test_the_view_lists_waiting_keyed_requests_in_arrival_order(tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release = _gate(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 30.0)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(chat, c, **_call("holder"))
            assert reached.wait(10)
            waiting: list[Future[httpx.Response]] = []
            try:
                waiting.append(pool.submit(chat, c, **_call("a", "superclaw-default")))
                _until(c, lambda v: len(v["waiting"]) == 1)
                waiting.append(pool.submit(chat, c, **_call("b", "general")))
                first = _until(c, lambda v: len(v["waiting"]) == 2)
                time.sleep(0.05)
                second = _queue(c)
            finally:
                release.set()
            assert [f.result(10).status_code for f in (holder, *waiting)] == [200, 200, 200]
        assert (first["limit"], first["in_flight"]) == (1, 1)
        assert _entries(first) == [("ses-a", "superclaw-default", 1, False), ("ses-b", "general", 2, False)]
        assert all(s["waited_ms"] > f["waited_ms"] for f, s in zip(first["waiting"], second["waiting"], strict=True))
        assert _queue(c) == {"limit": 1, "in_flight": 0, "waiting": []}


def test_a_refused_request_is_listed_away_in_its_place_and_its_retry_present_again(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release = _gate(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.3, 30.0)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(chat, c, **_call("holder"))
            assert reached.wait(10)
            try:
                assert chat(c, **_call("early")).status_code == 503
                later = pool.submit(chat, c, **_call("later"))
                away = _until(c, lambda v: len(v["waiting"]) == 2)
                retried = pool.submit(chat, c, **_call("early"))
                present = _until(c, lambda v: not v["waiting"][0]["away"])
            finally:
                release.set()
            for f in (holder, later, retried):
                f.result(10)
    assert _entries(away) == [("ses-early", "superclaw-default", 1, True), ("ses-later", "superclaw-default", 2, False)]
    assert _entries(present)[0] == ("ses-early", "superclaw-default", 1, False)
    # The retry is the same ticket; the later request is another one.
    assert present["waiting"][0]["ticket_id"] == away["waiting"][0]["ticket_id"] != away["waiting"][1]["ticket_id"]
    assert [e["message_id"] for e in away["waiting"]] == ["msg-early", "msg-later"]


def test_an_unkeyed_waiting_request_is_not_listed_but_counts_toward_later_positions(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release = _gate(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 30.0)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(chat, c)
            assert reached.wait(10)
            try:
                unkeyed = pool.submit(chat, c)
                time.sleep(0.2)  # the unkeyed request is waiting before the keyed one arrives
                keyed = pool.submit(chat, c, **_call("keyed"))
                view = _until(c, lambda v: len(v["waiting"]) == 1)
            finally:
                release.set()
            for f in (holder, unkeyed, keyed):
                f.result(10)
    assert _entries(view) == [("ses-keyed", "superclaw-default", 2, False)]


def test_tickets_that_took_a_slot_or_were_refused_for_good_are_not_listed(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release = _gate(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.3, 0.5)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(1) as pool:
            holder = pool.submit(chat, c, **_call("holder"))
            assert reached.wait(10)
            try:
                assert [chat(c, **_call("early")).status_code for _ in range(2)] == [503, 424]
                refused = _queue(c)
            finally:
                release.set()
            holder.result(10)
    assert (refused["in_flight"], refused["waiting"]) == (1, [])


def test_a_request_cancelled_while_waiting_is_listed_away_until_the_grace_passes() -> None:
    now = [100.0]
    slots = LocalSlots(1, 30.0, 60.0, grace=5.0, clock=lambda: now[0])

    async def run() -> tuple[dict[str, Any], dict[str, Any]]:
        held = await slots.acquire(("ses-holder", "msg-holder", "superclaw-default"))
        waiter = asyncio.create_task(slots.acquire(("ses-a", "msg-a", "superclaw-default")))
        await asyncio.sleep(0)
        now[0] += 2.0
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        cancelled = slots.view().model_dump(mode="json")
        now[0] += 5.5
        expired = slots.view().model_dump(mode="json")
        held.release()
        return cancelled, expired

    cancelled, expired = asyncio.run(run())
    assert cancelled["waiting"] == [{"ticket_id": cancelled["waiting"][0]["ticket_id"], "session_id": "ses-a",
                                     "message_id": "msg-a", "agent": "superclaw-default", "position": 1,
                                     "waited_ms": 2000, "away": True}]
    assert expired["waiting"] == []


def test_a_ticket_after_a_restart_does_not_repeat_an_earlier_ticket_id() -> None:
    async def first_ticket(slots: LocalSlots) -> str:
        held = await slots.acquire(None)
        waiter = asyncio.create_task(slots.acquire(("ses-a", "msg-a", "superclaw-default")))
        await asyncio.sleep(0)
        ticket = str(slots.view().waiting[0].ticket_id)
        waiter.cancel()
        held.release()
        return ticket

    # Two processes in turn: the same arrival order, and a new id.
    assert asyncio.run(first_ticket(LocalSlots(1, 30.0))) != asyncio.run(first_ticket(LocalSlots(1, 30.0)))


def test_the_view_answers_without_a_local_upstream_rejects_a_query_and_does_not_log_reads(
        tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    with app(tmp_path / "lrm") as c:
        with caplog.at_level(logging.DEBUG):
            assert _queue(c) == {"limit": 1, "in_flight": 0, "waiting": []}
        assert not [r for r in caplog.records if r.name.startswith(LOGGER) and "local-queue" in r.getMessage()]
        refused = c.get(QUEUE, params={"x": "1"})
        assert (refused.status_code, error_code(refused)) == (400, "invalid_request")


def _key(name: str) -> tuple[str, str, str]:
    return f"ses-{name}", f"msg-{name}", "superclaw-default"


async def _queued(slots: LocalSlots, key: tuple[str, str, str], turn: str | None = None) -> asyncio.Task[Any]:
    """A call that waits for the slot; it is in the queue when this returns."""
    task = asyncio.create_task(slots.acquire(key, turn))
    await asyncio.sleep(0)
    return task


def _sessions(slots: LocalSlots) -> list[str]:
    return [str(e.session_id) for e in slots.view().waiting]


@pytest.mark.parametrize(("second", "advance_held", "advance_after", "first_served"), [
    pytest.param({"key": _key("a")}, 0.0, 0.0, "ses-a", id="the root turn's next call keeps the turn's order"),
    pytest.param({"key": _key("a")}, 11.0, 0.0, "ses-d", id="past the cap the next call queues at the back"),
    pytest.param({"key": _key("a")}, 0.0, 6.0, "ses-d", id="past the idle limit the next call queues at the back"),
    pytest.param({"key": _key("a-child"), "turn": "turn-a"}, 0.0, 0.0, "ses-a-child",
                 id="a delegated call with the turn header keeps the turn's order"),
    pytest.param({"key": _key("a-child")}, 0.0, 0.0, "ses-d",
                 id="a delegated call without the turn header queues as its own arrival"),
])
def test_a_turn_s_later_call_waits_in_the_turn_s_order(
        second: dict[str, Any], advance_held: float, advance_after: float, first_served: str) -> None:
    now = [100.0]
    slots = LocalSlots(1, 30.0, 60.0, clock=lambda: now[0], turn_cap=10.0, turn_idle=5.0)

    async def run() -> tuple[list[str], str]:
        held = await slots.acquire(_key("holder"))
        first = await _queued(slots, _key("a"), second.get("turn"))
        c, d = await _queued(slots, _key("c")), await _queued(slots, _key("d"))
        held.release()
        a = await first
        now[0] += advance_held
        a.release()  # the turn runs a tool: its slot goes to the next waiting turn
        c_slot = await c
        now[0] += advance_after
        later = await _queued(slots, second["key"], second.get("turn"))
        queue = _sessions(slots)
        c_slot.release()
        done, _ = await asyncio.wait((later, d), return_when=asyncio.FIRST_COMPLETED)
        winner = done.pop()
        winner.result().release()
        for task in (later, d):
            if task is not winner:
                (await task).release()
        return queue, second["key"][0] if winner is later else "ses-d"

    queue, served = asyncio.run(run())
    assert (queue[0], served) == (first_served, first_served)


def test_a_turn_that_comes_back_after_the_cap_keeps_its_new_order_for_its_later_calls() -> None:
    now = [100.0]
    slots = LocalSlots(1, 30.0, 60.0, clock=lambda: now[0], turn_cap=10.0, turn_idle=5.0)

    async def run() -> list[str]:
        (await slots.acquire(_key("a"))).release()
        now[0] += 11.0  # past the cap: the turn's next call starts its record again
        held = await slots.acquire(_key("a"))
        later_turn = await _queued(slots, _key("e"))
        next_call = await _queued(slots, _key("a"))
        queue = _sessions(slots)
        held.release()
        for task in (next_call, later_turn):
            (await asyncio.wait_for(task, 1)).release()
        return queue

    assert asyncio.run(run()) == ["ses-a", "ses-e"]


def test_a_free_slot_goes_to_another_turn_while_a_turn_runs_a_tool() -> None:
    slots = LocalSlots(1, 30.0)

    async def run() -> None:
        (await slots.acquire(_key("a"))).release()
        other = await asyncio.wait_for(slots.acquire(_key("b")), 1)
        other.release()

    asyncio.run(run())


def test_calls_of_one_turn_waiting_together_go_ahead_of_a_later_turn_with_their_own_tickets() -> None:
    slots = LocalSlots(1, 30.0)

    async def run() -> tuple[list[str], list[str]]:
        held = await slots.acquire(_key("a"), "turn-a")  # the root call starts the turn, then delegates
        tasks = [await _queued(slots, _key("b"), "turn-b")]
        tasks += [await _queued(slots, _key(f"a-child-{n}"), "turn-a") for n in (1, 2)]
        view = slots.view().waiting
        held.release()
        for task in (tasks[1], tasks[2], tasks[0]):  # the order the slot is granted in
            (await asyncio.wait_for(task, 1)).release()
        return [str(e.session_id) for e in view], [str(e.ticket_id) for e in view]

    sessions, tickets = asyncio.run(run())
    assert sessions == ["ses-a-child-1", "ses-a-child-2", "ses-b"]
    assert len(set(tickets)) == 3


def test_consecutive_calls_of_one_turn_are_listed_with_different_tickets() -> None:
    slots = LocalSlots(1, 30.0)

    async def run() -> tuple[str, str]:
        held = await slots.acquire(_key("holder"))
        call = await _queued(slots, _key("a"))
        first = str(slots.view().waiting[0].ticket_id)
        held.release()
        held = await call
        call = await _queued(slots, _key("a"))
        second = str(slots.view().waiting[0].ticket_id)
        held.release()
        (await call).release()
        return first, second

    first, second = asyncio.run(run())
    assert first != second


def test_the_turn_header_orders_a_delegated_call_and_a_malformed_one_is_rejected(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release = _gate(mock)

    def turn_call(name: str, turn: str) -> dict[str, Any]:
        call = _call(name)
        call["headers"]["x-opencode-turn-id"] = turn
        return call

    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 30.0)) as c:
        configure(c, **LOCAL_SETTINGS)
        malformed = chat(c, **turn_call("bad", "-turn"))
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(chat, c, **turn_call("a", "msg-a"))  # the root call starts the turn
            assert reached.wait(10)
            try:
                waiting = [pool.submit(chat, c, **_call("b"))]
                _until(c, lambda v: len(v["waiting"]) == 1)
                waiting.append(pool.submit(chat, c, **turn_call("a-child", "msg-a")))
                view = _until(c, lambda v: len(v["waiting"]) == 2)
            finally:
                release.set()
            assert [f.result(10).status_code for f in (holder, *waiting)] == [200] * 3
    assert [e["session_id"] for e in view["waiting"]] == ["ses-a-child", "ses-b"]
    assert (malformed.status_code, error_code(malformed)) == (400, "invalid_request")
