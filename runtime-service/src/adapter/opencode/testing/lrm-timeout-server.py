# SPDX-License-Identifier: Apache-2.0
"""Real single-user LRM with short fixture-only deadlines and a synthetic local upstream."""
import json
from pathlib import Path
import socket
import sys

import uvicorn

from llmrouter_manager.app import build_instance_app
from llmrouter_manager.config.deployment import parse_deployment_config
from llmrouter_manager.upstreams.connection import UpstreamTimeouts
from llmrouter_manager.upstreams.registry import UpstreamRegistry


root, upstream = sys.argv[1:]
config = parse_deployment_config({
    "schema_version": 2,
    "local": {"base_url": upstream, "models": {
        "fixture": {"kind": "chat", "context": 65536, "tokenizer": "unknown"},
    }},
    "cloud_providers": [],
})
# Leave scheduling headroom for healthy follow-ups on shared CI runners. Connect stays below first_token, as in the
# defaults, so a stalled connection fails on the connect deadline.
app = build_instance_app(Path(root), UpstreamRegistry.from_config(config, {}),
                         UpstreamTimeouts(connect=0.5, first_token=1, stream_idle=1, model_probe=1))
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
sock.listen()
defaults = UpstreamTimeouts()
print(json.dumps({"port": sock.getsockname()[1], "default_timeouts": {
    "connect": defaults.connect, "first_token": defaults.first_token, "stream_idle": defaults.stream_idle,
}}), flush=True)
uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False)).run(sockets=[sock])
