# Runtime upgrade fixtures

`format-7.sqlite3` is a capture from the format-7 Runtime. It holds a completed turn with an
attachment, a native handle and public reference, and a schedule with a completed run.
The fake Adapter supplies the native execution boundary; this fixture covers Runtime-owned data.
Captured SHA-256: `85e1a3a8dd85eaa96fcca97bbdbfbbd12981c569d3abe795f88d721c8d12aadc`.

`format-8.sqlite3` is a capture from the format-8 Runtime. It exercises the migration that adds
reply resource tables for artifacts and citations.
Captured SHA-256: `6b7529e8933e895f8c3c4fe4cbfbff23107e78f33e40fcb6f2fcd2f09142cfd3`.

`format-9.sqlite3` is a capture from the format-9 Runtime. It adds a workspace artifact with an
`available` and an `updated` publication, an artifact and a file citation, and a reply source list,
and exercises the migration that adds the external artifact table.
Captured SHA-256: `a4e520b6de8de2d7cdd5e34b04a3a0f24b1d35367d934679f492261379607f60`.

`format-10.sqlite3` is a capture from the format-10 Runtime. It holds a completed turn with a delegation to a child
agent, an external artifact and an artifact truncation marker, and exercises the migration that adds the local model
queue wait table.
Captured SHA-256: `604a3698b057f66621b40edff5f151603fec435e59dae65744e8b441b3436271`.

Keep the captured files unchanged. From the repository root with workspace dependencies installed,
run `bun test runtime-service/src/runtime/migrations.test.ts`.
