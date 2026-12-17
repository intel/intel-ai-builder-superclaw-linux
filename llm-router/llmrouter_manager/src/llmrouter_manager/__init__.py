"""SuperClaw LLMRouter Manager (LRM).

Entry point: ``python -m llmrouter_manager``, one LRM per instance.
"""

import os

# joblib (the latency router's PCA load and dump, through scikit-learn) probes
# multiprocessing at import by creating a POSIX semaphore, and its loky backend
# makes more under /dev/shm, a host-wide directory every instance shares.
# Serial joblib needs none. An explicit environment value takes precedence.
os.environ.setdefault("JOBLIB_MULTIPROCESSING", "0")

__version__ = "0.1.0"
