"""Use the bundled CA bundle for frozen macOS TLS verification when no override is set."""

import os
import sys
from pathlib import Path

if sys.platform == "darwin" and not (
    os.environ.get("SSL_CERT_FILE") or os.environ.get("SSL_CERT_DIR")
):
    try:
        import certifi

        path = certifi.where()
    except (ImportError, OSError):
        path = ""
    if Path(path).is_file():
        os.environ["SSL_CERT_FILE"] = path
