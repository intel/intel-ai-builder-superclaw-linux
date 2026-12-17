# SPDX-License-Identifier: Apache-2.0
"""Request slots of the local model service: at most ``limit`` chat requests are in flight, the rest wait in order.

A request with a queue key keeps its place across the agent's retries: a refusal it may retry leaves a ticket behind,
and the retry that brings the same key back waits in the ticket's original place.

A turn that has started on the local model keeps its order for its later model calls: each call gets its own ticket,
but waits in the order of the turn's first call, ahead of turns that arrived later, until the turn has kept that order for ``turn_cap`` seconds or no call
of it came for ``turn_idle`` seconds.

The queue state belongs to the event loop that serves the requests: acquire and view run on it, and a slot released
from a worker thread, as a stream's settlement is, is handed back to that loop to be released there."""
from __future__ import annotations

import asyncio
import itertools
import logging
import math
import secrets
import time
from dataclasses import dataclass
from typing import Callable, Mapping, Union

from contracts.lrm_local_queue import LrmLocalQueue

from ..errors import RouterError
from ..serving.log import LOGGER

_log = logging.getLogger(f"{LOGGER}.upstream")

# A request keeps its queue place across retries when it carries the session, the originating message and the agent.
QueueKey = tuple[str, str, str]

# A turn is named by the turn header when the request carries one, otherwise by its queue key: the calls of a root
# session turn share the session, the originating message and the agent.
TurnKey = Union[tuple[str], QueueKey]

# 503 lets the native session retry; Retry-After brings the retry back well inside the ticket's grace.
LOCAL_MODEL_BUSY_RETRY_STATUS = 503
LOCAL_MODEL_BUSY_RETRY_AFTER_S = 1
# 424, and a message without wording the agent reads as transient, so that the native session does not retry a
# request whose total queue time is spent or that has no place to come back to.
LOCAL_MODEL_BUSY_STATUS = 424
# How long a ticket whose request left waits for the retry before the place is given up.
TICKET_GRACE_S = 30.0
# The native session makes at most six attempts; the total wait must end in a 424 within them, so it may span at most
# five waits per attempt.
MAX_WAITS_PER_TOTAL = 5
# How long a turn keeps its order from its first arrival, so that a long turn cannot keep later turns waiting.
TURN_CAP_S = 600.0
# How long a turn's order outlives its last call: covers a tool run between two calls, and ends a finished turn.
TURN_IDLE_S = 120.0


@dataclass(eq=False)
class _Turn:
    order: int  # the arrival order of the turn's first call to take a slot
    first_seen: float  # when that call arrived
    active: int = 0  # calls of the turn waiting or holding a slot
    last_end: float = 0.0


@dataclass(eq=False)
class _Ticket:
    seq: int  # names the ticket; each call of a turn gets its own
    order: int  # the place in the queue: the turn's order, or the ticket's own arrival
    first_seen: float
    key: QueueKey | None
    waiter: asyncio.Future[None] | None = None  # set while its request is present and waiting
    left_at: float | None = None  # set while its request is away between retries


class LocalSlot:
    """One held slot. Releasing twice is harmless, because a stream is released from its settle and its response."""

    def __init__(self, slots: LocalSlots, turn: _Turn | None, loop: asyncio.AbstractEventLoop) -> None:
        self._slots: LocalSlots | None = slots
        self._turn = turn
        self._loop = loop

    def release(self) -> None:
        if not _on(self._loop):
            # Called from a worker thread: a free slot grants a waiting request, so only the owning loop may change
            # the count, the queue and the waiter's future.
            self._loop.call_soon_threadsafe(self.release)
            return
        slots, self._slots = self._slots, None
        if slots is not None:
            slots.release(self._turn)


class LocalSlots:
    """``limit`` is how many requests the local model service takes at once. One wait for a slot lasts at most
    ``queue_wait`` seconds; a keyed request may come back after it and wait again in its place, until ``total_wait``
    seconds have passed since it first arrived. A free slot goes to the present request that arrived first; a request
    that is away between retries does not hold a slot back. A request of a turn that has started waits in the order of
the turn's first call."""

    def __init__(self, limit: int = 1, queue_wait: float = 180.0, total_wait: float = 900.0,
                 grace: float = TICKET_GRACE_S, clock: Callable[[], float] = time.monotonic,
                 turn_cap: float = TURN_CAP_S, turn_idle: float = TURN_IDLE_S) -> None:
        if limit < 1 or not all(math.isfinite(v) and v > 0
                                for v in (queue_wait, total_wait, grace, turn_cap, turn_idle)):
            raise ValueError("Invalid LRM local concurrency configuration")
        self.limit = limit
        self.queue_wait = queue_wait
        self.total_wait = total_wait
        self._grace = grace
        self._turn_cap = turn_cap
        self._turn_idle = turn_idle
        self._clock = clock
        self._held = 0
        self._seq = itertools.count()
        # Ticket ids carry a value drawn at start, so a ticket after a restart never repeats an earlier id.
        self._ticket_prefix = secrets.token_hex(6)
        self._tickets: dict[QueueKey, _Ticket] = {}
        self._waiting: list[_Ticket] = []
        self._turns: dict[TurnKey, _Turn] = {}

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> LocalSlots:
        try:
            limit = int(env.get("LRM_LOCAL_MAX_CONCURRENCY") or 1)
            queue_wait = float(env.get("LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S") or 180.0)
            total = env.get("LRM_LOCAL_QUEUE_TOTAL_WAIT_TIMEOUT_S")
            # Unset, the total follows a lowered wait per attempt, so that setting only that one stays valid.
            total_wait = float(total) if total else min(900.0, MAX_WAITS_PER_TOTAL * queue_wait)
        except ValueError:
            raise ValueError("Invalid LRM local concurrency configuration") from None
        if total_wait > MAX_WAITS_PER_TOTAL * queue_wait:
            raise ValueError("Invalid LRM local concurrency configuration: LRM_LOCAL_QUEUE_TOTAL_WAIT_TIMEOUT_S must be "
                             f"at most {MAX_WAITS_PER_TOTAL} times LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S")
        return cls(limit, queue_wait, total_wait)

    async def acquire(self, key: QueueKey | None = None, turn_id: str | None = None) -> LocalSlot:
        """The slot, in order of first arrival. Cancellation while waiting takes no slot and keeps the place."""
        now = self._clock()
        self._expire(now)
        turn_key: TurnKey | None = (turn_id,) if turn_id is not None else key
        # Only a turn that has started on the local model has an order to keep.
        turn = self._turns.get(turn_key) if turn_key is not None else None
        if turn is not None:
            turn.active += 1
        try:
            order, first_seen = await self._acquire(key, turn, now)
        except BaseException:
            self._end_call(turn)  # left without a slot
            raise
        if turn is None and turn_key is not None:
            # The turn starts with this call: its order is the call's, and another call of it may have started meanwhile.
            turn = self._turns.get(turn_key)
            if turn is None:
                turn = self._turns[turn_key] = _Turn(order, first_seen)
            turn.active += 1
        return LocalSlot(self, turn, asyncio.get_running_loop())

    def _end_call(self, turn: _Turn | None) -> None:
        if turn is not None:
            turn.active -= 1
            turn.last_end = self._clock()

    async def _acquire(self, key: QueueKey | None, turn: _Turn | None, now: float) -> tuple[int, float]:
        """Waits for a slot and returns the order and arrival time the call held it with."""
        ticket = self._tickets.get(key) if key is not None else None
        if ticket is not None and ticket.waiter is not None:
            # The same key is already waiting, so this is not its retry: it queues on its own, without a place to keep.
            _log.debug("local.queue_key_in_use seq=%d", ticket.seq)
            key, ticket = None, None
        returning = ticket is not None
        if ticket is None:
            seq = next(self._seq)
            ticket = _Ticket(seq, turn.order if turn is not None else seq, now, key)
            if key is not None:
                self._tickets[key] = ticket
        ticket.left_at = None
        if self._held < self.limit:
            self._drop(ticket)
            self._held += 1
            return ticket.order, ticket.first_seen

        waiter: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        ticket.waiter = waiter
        self._waiting.append(ticket)
        remaining = ticket.first_seen + self.total_wait - now
        wait = min(self.queue_wait, remaining)
        # The last wait of a keyed request, and the only wait of an unkeyed one, ends the request.
        final = key is None or remaining <= self.queue_wait
        try:
            async with asyncio.timeout(max(wait, 0.0)):
                await waiter
        except TimeoutError:
            if waiter.done() and not waiter.cancelled():
                return ticket.order, ticket.first_seen  # granted just as the wait ran out
            self._leave(ticket)
            waited_ms = (self._clock() - now) * 1000
            total_ms = (self._clock() - ticket.first_seen) * 1000
            if final:
                self._drop(ticket)
                _log.warning("local.queue_exhausted limit=%d in_flight=%d keyed=%s returning=%s waited_ms=%d "
                             "total_waited_ms=%d", self.limit, self._held, key is not None, returning, waited_ms,
                             total_ms)
                raise RouterError("local_model_busy", "The local model service is busy; retry later",
                                  LOCAL_MODEL_BUSY_STATUS) from None
            _log.info("local.queue_retry_scheduled limit=%d in_flight=%d seq=%d returning=%s waited_ms=%d "
                      "total_waited_ms=%d", self.limit, self._held, ticket.seq, returning, waited_ms, total_ms)
            raise RouterError("local_model_busy", "The local model service is busy; retry later and keep the place",
                              LOCAL_MODEL_BUSY_RETRY_STATUS,
                              {"Retry-After": str(LOCAL_MODEL_BUSY_RETRY_AFTER_S)}) from None
        except asyncio.CancelledError:
            if waiter.done() and not waiter.cancelled():
                self.release(None)  # granted, then cancelled before the slot was used: pass it on
            else:
                self._leave(ticket)
            raise
        return ticket.order, ticket.first_seen

    def view(self) -> LrmLocalQueue:
        """The queue as Runtime reads it: one entry per keyed ticket, waiting or away, in queue order. A waiting
        request without a key has no entry but counts toward the places of the tickets behind it."""
        now = self._clock()
        self._expire(now)
        away = [t for t in self._tickets.values() if t.waiter is None and t.left_at is not None]
        queued = sorted([*self._waiting, *away], key=_place)
        waiting = [{"ticket_id": f"{self._ticket_prefix}-{t.seq}", "session_id": t.key[0], "message_id": t.key[1],
                    "agent": t.key[2], "position": index + 1,
                    "waited_ms": int((now - t.first_seen) * 1000), "away": t.waiter is None}
                   for index, t in enumerate(queued) if t.key is not None]
        return LrmLocalQueue.model_validate({"limit": self.limit, "in_flight": self._held, "waiting": waiting})

    def release(self, turn: _Turn | None) -> None:
        """A slot is free again; ``turn`` is the turn whose call held it, which has now ended."""
        self._end_call(turn)
        self._held -= 1
        self._grant_next()

    def _grant_next(self) -> None:
        while self._held < self.limit and self._waiting:
            ticket = min(self._waiting, key=_place)
            self._waiting.remove(ticket)
            waiter, ticket.waiter = ticket.waiter, None
            self._drop(ticket)
            if waiter is not None and not waiter.done():
                waiter.set_result(None)
                self._held += 1

    def _leave(self, ticket: _Ticket) -> None:
        """The request stops waiting; a keyed ticket stays for the retry, for at most the grace."""
        if ticket in self._waiting:
            self._waiting.remove(ticket)
        ticket.waiter = None
        ticket.left_at = self._clock()

    def _drop(self, ticket: _Ticket) -> None:
        if ticket.key is not None and self._tickets.get(ticket.key) is ticket:
            del self._tickets[ticket.key]

    def _expire(self, now: float) -> None:
        expired = [k for k, t in self._tickets.items()
                   if t.waiter is None and t.left_at is not None and now - t.left_at > self._grace]
        for key in expired:
            del self._tickets[key]
        if expired:
            _log.debug("local.queue_places_expired count=%d", len(expired))
        # A turn past its cap loses its order even with calls in flight; its next call queues at the back like a new
        # arrival and, once it takes a slot, starts the turn's record again with a new order and cap.
        ended = [k for k, t in self._turns.items()
                 if now - t.first_seen > self._turn_cap or (t.active == 0 and now - t.last_end > self._turn_idle)]
        for key in ended:
            del self._turns[key]
        if ended:
            _log.debug("local.queue_turns_expired count=%d", len(ended))


def _on(loop: asyncio.AbstractEventLoop) -> bool:
    try:
        return asyncio.get_running_loop() is loop
    except RuntimeError:  # no loop runs in this thread
        return False


def _place(ticket: _Ticket) -> tuple[int, int]:
    """Queue order: the turn's order first, then the call's own arrival among the calls of one turn."""
    return ticket.order, ticket.seq
