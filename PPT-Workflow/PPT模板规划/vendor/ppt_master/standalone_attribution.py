"""Require the upstream notice when using the extracted PPT Master engine."""
from hashlib import sha256
from pathlib import Path


def require_upstream_license():
    path = Path(__file__).with_name("LICENSE")
    expected = "80cefc234c1ec12a8cece4344f16300c634fa03df7891686fcf979e3828f0921"
    try:
        content = path.read_text(encoding="utf-8").encode("utf-8")
    except OSError as exc:
        raise RuntimeError("Keep the upstream MIT LICENSE beside the engine.") from exc
    if sha256(content).hexdigest() != expected:
        raise RuntimeError("The upstream MIT LICENSE and copyright notice must remain intact.")
