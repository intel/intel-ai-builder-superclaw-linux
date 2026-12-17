# SPDX-License-Identifier: Apache-2.0
"""botocore for LiteLLM's Bedrock event-stream decoding only: its code, its CA bundle and the bedrock-runtime service
definition, instead of the definitions of every AWS service (the default hook). Bedrock is called with a Bearer API
key; nothing signs requests or loads another service."""
from PyInstaller.utils.hooks import collect_data_files

hiddenimports = ["html.parser"]
datas = collect_data_files("botocore", includes=["cacert.pem", "data/*.json", "data/bedrock-runtime/**"])
