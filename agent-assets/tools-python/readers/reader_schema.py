"""The two names the readers took from llama_index.core, without it.

Importing any llama_index.core module loads the whole library. The readers need only a base
class and a document with `text` and `metadata`. The document also accepts the `extra_info`
argument that readers pass. llama-index-core remains available to agent-written scripts.
"""
from typing import Any, Mapping, Optional


class Document:
    """A reader's output: its text (str, or bytes for a PDF page) and metadata."""

    def __init__(self, text: Any = "", metadata: Optional[Mapping[str, Any]] = None,
                 extra_info: Optional[Mapping[str, Any]] = None) -> None:
        self.text = text
        self.metadata = dict(metadata if metadata is not None else extra_info or {})

    @property
    def extra_info(self) -> dict[str, Any]:
        """llama_index's older name for `metadata`."""
        return self.metadata


class BaseReader:
    """What each reader implements."""

    def load_data(self, *args: Any, **kwargs: Any) -> list[Document]:
        raise NotImplementedError
