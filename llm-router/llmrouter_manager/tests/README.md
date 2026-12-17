# Router tests

## Layout

Tests run against the LRM package (`llmrouter_manager`), mostly through its HTTP app. Persistent-format fixtures are in
`fixtures/`.

## Conventions

- Name files after the capability they cover, not after a delivery milestone: `test_chat.py` (data plane),
  `test_auto_routing.py` (routing text, KaLM embedding validation, scorer), `test_context_policy.py`,
  `test_serving.py` (stop handling, request logs, log configuration and sanitizing), `test_model_settings.py`, `test_upstreams.py`,
  `test_upstream_admin.py`, `test_credentials.py`, `test_usage.py`, `test_dependency_guard.py` and so on. Add a test to
  the file of its capability; start a new file only for a new capability.
- Shared upstreams, fakes and helpers (`CONFIG`, `P`, timeouts, `FakeScorer`, `app`, `configure`, `chat`,
  `upstream_mock`, ...) live in `support.py`; import them with `from .support import ...`. Do not import from
  another test module.
- Per-area data, request helpers and fakes with area-specific behavior stay in their test module.
- Tests run on native Linux (the stores use POSIX file APIs).

## Running

A plain `pytest` in this directory collects `tests/` (`testpaths` in `pyproject.toml`); this is the suite for local
verification and CI.

```sh
uv run --directory llm-router/llmrouter_manager pytest
```

From `llm-router/`, pass the path (`pytest llmrouter_manager/tests`). A bare `pytest` there reads the workspace
`pyproject.toml` instead, so `asyncio_mode` is unset and the `async def` tests fail.
