# SPDX-License-Identifier: Apache-2.0
"""Every built-in catalog entry is a valid, distinct cloud provider."""
from __future__ import annotations

from contracts.lrm_instance_cloud_catalog_view import LrmInstanceCloudCatalogView

from llmrouter_manager.config.provider_catalog import BY_ID, CATALOG
from llmrouter_manager.upstreams.registry import EMPTY_REGISTRY


def test_entries_are_distinct_valid_cloud_providers() -> None:
    assert len(BY_ID) == len(CATALOG)
    view = EMPTY_REGISTRY.catalog_view()  # validates every entry against the contract
    assert isinstance(view, LrmInstanceCloudCatalogView)
    assert [e.catalog_id for e in view.entries] == [e.catalog_id for e in CATALOG]
    assert all(not e.configured for e in view.entries)
    assert all(e.base_url.startswith("https://") for e in CATALOG)
    # Reserved upstream IDs: the local upstream, and the cloud provider the URL variables define (§4.6).
    assert "local" not in BY_ID and "cloud" not in BY_ID


def test_providers_without_chat_completions_are_left_out() -> None:
    assert "perplexity" not in BY_ID and "perplexity-agent" not in BY_ID
