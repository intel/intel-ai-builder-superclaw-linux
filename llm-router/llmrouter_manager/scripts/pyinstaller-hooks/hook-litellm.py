# SPDX-License-Identifier: Apache-2.0
"""LiteLLM for the per-instance LRM: every submodule (LiteLLM imports most of them lazily by name) and the data files
its translation reads (model map, tokenizer cache, prompt templates). Left out: the Python sources (the bytecode is
bundled), the proxy admin UI and API docs, documentation, and the optional Rust extension, which the Responses and
Converse routes LRM uses do not load (the build script excludes it)."""
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

hiddenimports = collect_submodules("litellm", filter=lambda name: not name.startswith("litellm.rust_bridge._native"))
datas = collect_data_files("litellm", excludes=[
    "proxy/_experimental/out/**", "proxy/swagger/**", "**/*.md", "rust_bridge/_native*",
])
