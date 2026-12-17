# Linux LRM binary

In a source-repository checkout, prepare the weights with `git lfs pull --include='llm-router/llmrouter_manager/src/llmrouter_manager/data/*.pkl'` and `git lfs fsck`. A source snapshot supplies the weights directly and does not use Git LFS.

From the repository root on native Linux:

```sh
uv sync --project llm-router/llmrouter_manager --locked --no-dev
llm-router/llmrouter_manager/scripts/build_linux_instance_binary.sh /path/to/release-output
(cd /path/to/release-output && sha512sum -c "llmrouter-manager-instance-linux-$(uname -m).sha512")
```

`build_linux_instance_binary.sh` packages the `python -m llmrouter_manager` entry as
`llmrouter-manager-instance-linux-<architecture>`. The binary takes the same flags as
`python -m llmrouter_manager` (`--data-root`, `--port`, optional
`--deployment-config`, `--router-artefacts` and `--parent-pid`). Only the onedir
layout and `python -m` support `--parent-pid`: a onefile executable runs Python
in a child of its unpacking bootloader, so the given PID is never its parent and
it exits at startup with `lrm.parent_gone`. `deploy/Dockerfile` builds it
with `LRM_PACKAGE_LAYOUT=onedir build_linux_instance_binary.sh`, which writes a
pre-unpacked directory `llmrouter-manager-instance-linux-<architecture>/`
(launcher plus `_internal/`) and no checksum, and installs that directory in
the runtime image as `/opt/superclaw/lrm/` with launcher
`/opt/superclaw/lrm/llmrouter-instance`. Starting from the image layer avoids
extracting the bundle into each container's writable layer, which the instance
disk quota does not cover. The default layout, `onefile`, is the Release
artefact. `lrm_image_outputs.py` digests the inputs of that image stage and checks
a directory of its exported outputs, so `deploy/build.sh` can reuse an earlier
build through `SUPERCLAW_LRM_DIR`.

The builds use the workspace Python (`llm-router/.venv/bin/python`) and a pinned
PyInstaller tool. Override the interpreter with `LRM_BUILD_PYTHON` if necessary.
By default the output is a **single-file** executable;
the script writes and prints its SHA-512 checksum. Upload both files as Release
assets rather than committing the executable to Git. Build on the target Linux
architecture and test on the intended distribution: this is not a fully static
binary and PyInstaller extracts its bundled files to temporary storage at launch.

The file contains the Python runtime, required Python modules, tokenizer,
trained PCA and latent-factor weights. The deployment configuration, data root,
master key and upstream keys remain external; supply keys through the service
environment or the API, never through the build script or Release assets. Only build from trusted pickle artefacts. Full launch flags and
network constraints are in the [router README](../README.md).

No benchmark script or provider credentials are distributed with the binary.
