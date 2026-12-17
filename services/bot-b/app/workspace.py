from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path


def make_workspace(root: Path | None = None) -> Path:
    configured = os.environ.get("TEMP_ROOT", "").strip()
    default_root = Path(configured) if configured else Path(tempfile.gettempdir()) / "bot-b"
    base = root if root is not None else default_root
    base.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix="job-", dir=base))


def wipe_workspace(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path)
    if path.exists():
        raise RuntimeError(f"failed to wipe workspace {path.name}")
