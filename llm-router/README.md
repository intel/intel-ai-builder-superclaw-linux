# `llm-router/` - per-instance LRM workspace

This directory is the Python `uv` workspace for the per-instance LLM Router
Manager (LRM). The workspace is rooted at `llm-router/pyproject.toml`; its
members are `llmrouter_manager` and the generated Python contracts in
`shared/contracts/generated/python`.

The image builds LRM from this workspace and runs it inside the instance container, next to Runtime and the agent. See the [LRM component guide](llmrouter_manager/README.md) for development and operation.

## Workspace

From this directory, resolve or verify the workspace with:

```sh
uv sync --all-packages
uv lock --check
```

Run the current LRM tests with:

```sh
uv run --package llmrouter-manager pytest llmrouter_manager/tests
```
