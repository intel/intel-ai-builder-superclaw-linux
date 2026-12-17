<!-- SPDX-License-Identifier: Apache-2.0 -->
# SuperClaw Linux Backend

This repository builds the SuperClaw agent instance: one self-contained image that runs Runtime, Adapter, OpenCode and the instance's own LRM, serves a single agent through the Runtime API, and keeps its persistent data in two volumes, home and workspace. An instance runs on its own in Docker or rootless Podman. The customer system owns user accounts, login, permissions and instance orchestration, and its Gateway forwards requests to each instance's URL; there is no SuperClaw Gateway.

See the [Runtime API reference](shared/contracts/generated/docs/runtime-api.md) and [OpenAPI document](shared/contracts/generated/openapi/runtime.openapi.json) for the HTTP interface.

## Architecture overview

![SuperClaw agent instance](docs/diagrams/instance-architecture.svg)

## Repository layout

| Path | Contents |
|---|---|
| `runtime-service/` | Runtime, Adapter and the container entry that starts and supervises them |
| `llm-router/` | The per-instance LRM (Python `uv` workspace) |
| `agent-assets/` | Locked public OpenCode source, one SuperClaw patch and the build recipe, the `pro` agent profile and Python tools |
| `shared/contracts/` | Schema sources, the Runtime route registry, and generated TypeScript/Python bindings and OpenAPI |
| `deploy/` | [Image definition](deploy/Dockerfile) and [build entry](deploy/build.sh) |
| `tools/lint/` | Repository lint (`pnpm lint`) |
| `examples/runtime-demo/` | Host-side demo UI |

## Development prerequisites

**Host.** A Linux x86-64 host or VM with systemd, Docker or rootless Podman, and cgroup v2; the image does not build or run on ARM. WSL2 works for development and testing only, with systemd enabled (`[boot] systemd=true` in `/etc/wsl.conf`), the container engine running inside the distro (not the Windows `docker.exe`), and the data root on the distro's own filesystem rather than `/mnt/*`. Check that `systemctl` can manage services, `podman info` (or `docker info`) succeeds, and `stat -fc %T /sys/fs/cgroup` returns `cgroup2fs`.

**Tools.** To build and run the single-instance demo:

| Tool | Version | Needed for |
|---|---|---|
| Podman (default) or Docker | Rootless Podman, or a Docker daemon | Building and running the image |
| Git | Any recent | Cloning and building the image |
| Bun | **1.3.14**, the `oven/bun` image pinned in `deploy/Dockerfile` | Runtime build; `deploy/build-runtime.sh` refuses another version |
| Node.js and pnpm | Node from `.nvmrc`; pnpm from `packageManager` in `package.json` | Workspace install, contracts and lint |
| Python | 3.11 or later | Host-side scripts and the LRM |
| curl and OpenSSL | Any recent | Health checks and demo key setup |
| `uv` | Any recent | Only when working on `llm-router/`; the image build brings its own |

Take versions from the files named above if they differ from this table.

**Network and resources.**

- The image build downloads from the container registry, public GitHub, npm and the Bun compiler distribution, because OpenCode is compiled from public source inside the build. Image pulls use the current shell's proxy variables.
- Allow several GB of free disk: the finished image is about 1.6 GB, and the OpenCode compile stage's intermediate layer is about 6 GB.
- The image contains no model service. Running turns needs a local or cloud model upstream; see [Model upstreams](#run-the-single-instance-demo).

## Clone and submodules

```bash
git clone <repository-url> && cd <repository>
```

The source snapshot includes the LRM routing artefacts as ordinary files.
The `agent-assets/opencode` submodule is kept for inspection and for rebasing the patch. It is not needed to build
or run the image. Initialize it with `git submodule update --init agent-assets/opencode`.

## OpenCode source and patch

OpenCode is not vendored or committed as a binary. The image build fetches the public commit locked in `agent-assets/opencode-source.json`, applies `agent-assets/opencode-patches/superclaw.patch` and compiles it; a patch that does not apply fails the build. Change OpenCode behavior only by editing that patch, never the submodule checkout, and update the source lock and `agent-assets/PIN` with it; `pnpm lint pin` checks that they agree. See the [patch guide](agent-assets/opencode-patches/README.md) and the [source-build guide](agent-assets/README.md).

## Run the single-instance demo

Both engines use the same `deploy/Dockerfile`. The example uses Docker; set `SUPERCLAW_ENGINE=podman` for rootless Podman.

```bash
pnpm install --frozen-lockfile
export SUPERCLAW_ENGINE=docker
export SUPERCLAW_DEPLOY_IMAGE=localhost/superclaw-runtime:demo
bash deploy/build.sh
```

Use a persistent local filesystem for the data root. Create these directories and generate the LRM master key once
for a new instance. Back up the key separately; LRM needs the original key to read stored upstream keys.

```bash
DATA_ROOT=${DATA_ROOT:-"$HOME/.local/share/superclaw-runtime-$SUPERCLAW_ENGINE"}
install -d -m 0700 "$DATA_ROOT" "$DATA_ROOT"/{home,workspace,secrets}
(umask 077; set -o noclobber; openssl rand -base64 32 > "$DATA_ROOT/secrets/lrm-master.key")
sudo chown 10001:10001 "$DATA_ROOT"/{home,workspace} "$DATA_ROOT/secrets/lrm-master.key"
```

For rootless Podman, replace `sudo chown` with `podman unshare chown`. Rootless Podman needs subordinate UID/GID ranges
in `/etc/subuid` and `/etc/subgid`, `newuidmap` and `newgidmap`. The example uses an SELinux-disabled host. Never share
one data directory between Docker and Podman.

Start the instance with a service token and publish Runtime only on host loopback:

```bash
export SUPERCLAW_CONTAINER_TOKEN=$(openssl rand -hex 32)
"$SUPERCLAW_ENGINE" run -d --name superclaw-runtime-demo -p 127.0.0.1:18080:8080 \
  --mount "type=bind,source=$DATA_ROOT/home,target=/home/agent" \
  --mount "type=bind,source=$DATA_ROOT/workspace,target=/workspace" \
  --mount "type=bind,source=$DATA_ROOT/secrets/lrm-master.key,target=/run/secrets/lrm-master-key,readonly" \
  --env LRM_SECRET_KEY_FILE=/run/secrets/lrm-master-key \
  --env SUPERCLAW_USERID=default --env SUPERCLAW_CONTAINER_TOKEN --env TZ=UTC \
  "$SUPERCLAW_DEPLOY_IMAGE"
```

The token authenticates a caller to the instance. Your backend manages users and their permissions. The demo UI
forwards this token on behalf of its callers; keep it on a trusted host.

Check that the instance is up:

```bash
RT=http://127.0.0.1:18080
curl -fsS -H "Authorization: Bearer $SUPERCLAW_CONTAINER_TOKEN" "$RT/v1/readiness"
curl -fsS -H "Authorization: Bearer $SUPERCLAW_CONTAINER_TOKEN" "$RT/v1/status"
curl -fsS -H "Authorization: Bearer $SUPERCLAW_CONTAINER_TOKEN" "$RT/v1/info"   # version, agent_version, agent_build, contract
```

- **Model upstreams.** Set the local upstream with `PUT /v1/lrm/local` and create cloud providers with
  `PUT /v1/lrm/cloud/providers/{provider_id}`, or use the [demo UI](examples/runtime-demo/README.md) model settings
  panel. `cloud-model` needs a cloud provider; `auto` needs both upstreams and a local embedding model.
- **Model service on the host.** Use an address reachable from the container. With Docker, add
  `--add-host host.docker.internal:host-gateway` to the run command and use `host.docker.internal` in the upstream
  address; with Podman, use `host.containers.internal`. Add that host to the container's `NO_PROXY` if it uses an HTTP proxy.

```bash
SUPERCLAW_DEMO_TOKEN="$SUPERCLAW_CONTAINER_TOKEN" sh examples/runtime-demo/runtime-ui.sh
```

Open `http://127.0.0.1:18081/`, configure an upstream and select a model, then send a message.
Stop and remove the demo with `"$SUPERCLAW_ENGINE" stop superclaw-runtime-demo` and
`"$SUPERCLAW_ENGINE" rm superclaw-runtime-demo`; the data directories remain on disk.

## Logs

Runtime, Adapter and LRM write one-line records to the container's stderr. Run the commands as the user that started the container:

```bash
"$SUPERCLAW_ENGINE" logs -f -t superclaw-runtime-demo 2>&1                          # follow
"$SUPERCLAW_ENGINE" logs --since 10m superclaw-runtime-demo 2>&1                    # last 10 minutes
"$SUPERCLAW_ENGINE" logs superclaw-runtime-demo 2>&1 | grep -E ' (WARNING|ERROR) '  # problems only
"$SUPERCLAW_ENGINE" logs superclaw-runtime-demo 2>&1 | grep 'REQUEST_ID'            # the request_id from an API error response
"$SUPERCLAW_ENGINE" logs -t superclaw-runtime-demo > run.log 2>&1                   # export to a file
```

Records have the form `<UTC time> <LEVEL> <component> <event> key=value ...` and never contain prompts, replies,
file contents, tokens or keys. To get more detail, pass `--env SUPERCLAW_LOG_LEVEL=DEBUG` when starting the container.
Logs are lost when the container is removed, so export them first.

## Component documentation

- [Runtime and container entry](runtime-service/README.md)
- [OpenCode Adapter](runtime-service/src/adapter/README.md)
- [LLMRouter Python workspace](llm-router/README.md)
- [LLMRouter Manager](llm-router/llmrouter_manager/README.md)
- [OpenCode source build and agent assets](agent-assets/README.md)
- [Shared contracts](shared/contracts/README.md)
- [Runtime demo UI](examples/runtime-demo/README.md)

## License

This repository is licensed under Apache 2.0 (`LICENSE`). The image also ships the upstream OpenCode license at `/opt/superclaw/licenses/LICENSE.opencode`.
