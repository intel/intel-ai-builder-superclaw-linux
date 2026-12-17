# SPDX-License-Identifier: Apache-2.0
"""Cloud providers built into the router.

A catalog entry becomes a cloud provider whose ``provider_id`` equals its ``catalog_id``; a provider outside
the catalog cannot take a catalog ID. Entries use the provider's OpenAI-compatible address. Amazon Bedrock is the exception:
one region's runtime address, called through Converse; other regions are added with a custom ID.
Edit ``CATALOG`` by hand when adding a provider; an OpenAI-compatible address must serve ``/models`` and
``/chat/completions``.
"""
from __future__ import annotations

from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal, Mapping


@dataclass(frozen=True)
class CatalogEntry:
    catalog_id: str
    display_name: str
    base_url: str
    type: Literal["openai_compatible", "bedrock_converse"] = "openai_compatible"


CATALOG: tuple[CatalogEntry, ...] = (
    CatalogEntry("deepseek", "DeepSeek", "https://api.deepseek.com"),
    CatalogEntry("openai", "OpenAI", "https://api.openai.com/v1"),
    CatalogEntry("anthropic", "Anthropic", "https://api.anthropic.com/v1"),
    CatalogEntry("google", "Google", "https://generativelanguage.googleapis.com/v1beta/openai"),
    CatalogEntry("xai", "xAI", "https://api.x.ai/v1"),
    CatalogEntry("mistral", "Mistral", "https://api.mistral.ai/v1"),
    CatalogEntry("zhipuai", "Zhipu AI", "https://open.bigmodel.cn/api/paas/v4"),
    CatalogEntry("zhipuai-coding-plan", "Zhipu AI Coding Plan", "https://open.bigmodel.cn/api/coding/paas/v4"),
    CatalogEntry("zai", "Z.AI", "https://api.z.ai/api/paas/v4"),
    CatalogEntry("zai-coding-plan", "Z.AI Coding Plan", "https://api.z.ai/api/coding/paas/v4"),
    CatalogEntry("minimax", "MiniMax (minimax.io)", "https://api.minimax.io/v1"),
    CatalogEntry("minimax-cn", "MiniMax (minimaxi.com)", "https://api.minimax.cn/v1"),
    CatalogEntry("minimax-cn-coding-plan", "MiniMax Token Plan (minimaxi.com)", "https://api.minimax.cn/v1"),
    CatalogEntry("minimax-coding-plan", "MiniMax Token Plan (minimax.io)", "https://api.minimax.io/v1"),
    CatalogEntry("alibaba", "Alibaba", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
    CatalogEntry("alibaba-cn", "Alibaba (China)", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
    CatalogEntry("alibaba-coding-plan", "Alibaba Coding Plan", "https://coding-intl.dashscope.aliyuncs.com/v1"),
    CatalogEntry("alibaba-coding-plan-cn", "Alibaba Coding Plan (China)", "https://coding.dashscope.aliyuncs.com/v1"),
    CatalogEntry("alibaba-token-plan", "Alibaba Token Plan",
                 "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
    CatalogEntry("alibaba-token-plan-cn", "Alibaba Token Plan (China)",
                 "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"),
    CatalogEntry("tencent-coding-plan", "Tencent Coding Plan (China)", "https://api.lkeap.cloud.tencent.com/coding/v3"),
    CatalogEntry("tencent-tokenhub", "Tencent TokenHub", "https://tokenhub.tencentmaas.com/v1"),
    CatalogEntry("xiaomi", "Xiaomi", "https://api.xiaomimimo.com/v1"),
    CatalogEntry("xiaomi-token-plan-ams", "Xiaomi Token Plan (Europe)", "https://token-plan-ams.xiaomimimo.com/v1"),
    CatalogEntry("xiaomi-token-plan-cn", "Xiaomi Token Plan (China)", "https://token-plan-cn.xiaomimimo.com/v1"),
    CatalogEntry("xiaomi-token-plan-sgp", "Xiaomi Token Plan (Singapore)", "https://token-plan-sgp.xiaomimimo.com/v1"),
    CatalogEntry("openrouter", "OpenRouter", "https://openrouter.ai/api/v1"),
    CatalogEntry("amazon-bedrock-us-west-2", "Amazon Bedrock (us-west-2)",
                 "https://bedrock-runtime.us-west-2.amazonaws.com", "bedrock_converse"),
)

BY_ID: Mapping[str, CatalogEntry] = MappingProxyType({entry.catalog_id: entry for entry in CATALOG})
