# LRM upgrade fixture

`format-5.sqlite3` is a capture from the format-5 LRM. It contains saved and effective cloud
settings, a cloud provider at the format-5 default of 196608 tokens, an explicit 65536-token cloud
window, a 196608-token local window and encrypted test keys.
`test-master.key` is public deterministic **test material**, bytes 0 through 31 encoded as base64.
No customer data or real upstream key is included.
Captured database SHA-256: `e4fd50a2f4496098b2d35d3fe6f1617f2fe54bdac1232cc15cacad999a60f196`.

Keep the captured files unchanged. From the repository root, run the migration tests:

```sh
uv run --locked --project llm-router --package llmrouter-manager --group dev \
  pytest llm-router/llmrouter_manager/tests/test_migrations.py
```

## Format 7

`format-7.sqlite3` was captured using the format-7 `InstanceStore` at commit `4b1dba28d3698c300cf170d525c6c00874ec9648`.
It contains a local and a cloud upstream with encrypted test keys under the same `test-master.key`, an effective
copy (revision 1) with both models and both vision results, and a pending saved copy (revision 2) with another
cloud model and an unknown cloud vision result.
Captured database SHA-256: `721bdac9cf1aeb752b0745764e81b4387c591d8f92c2cc91e4d89aee3b535966`.

```sh
PYTHONPATH=/path/to/format-7-baseline/llm-router/llmrouter_manager/src \
  uv run --project llm-router --package llmrouter-manager \
  tests/e2e/generate_format7_lrm_fixture.py /path/to/output
cp /path/to/output/lrm/lrm.sqlite3 llm-router/llmrouter_manager/tests/fixtures/format-7.sqlite3
```

The generator refuses a baseline whose store is not format 7. Encryption nonces differ between runs, so a
regenerated file has the same content but another SHA-256.
