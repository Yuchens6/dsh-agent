"""Install PPTAgent's pinned HTML converter and Playwright driver for native Windows."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import sys
import subprocess
import tarfile
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / ".local/native"
RUNTIME = ROOT / ".tools/pptagent-win-1.1.37"
WHEEL = "https://files.pythonhosted.org/packages/d2/99/93d051f8795ea44912cca3ad788c07af71f8d8094a43c1aa21ac1d0e73c4/pptagent-1.1.37-py3-none-any.whl"
DRIVER = "https://registry.npmjs.org/playwright-core/-/playwright-core-1.62.0.tgz"

def fetch(url, digest, algorithm):
    if len(sys.argv) == 3:
        data = Path(sys.argv[1 if url == WHEEL else 2]).read_bytes()
    else:
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / "archive"
            subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; "
                "Invoke-WebRequest -UseBasicParsing -Uri $env:DSH_PACKAGE_URL -OutFile $env:DSH_PACKAGE_OUT -TimeoutSec 120"],
                env={**os.environ, "DSH_PACKAGE_URL": url, "DSH_PACKAGE_OUT": str(archive)}, check=True)
            data = archive.read_bytes()
    if hashlib.new(algorithm, data).digest() != digest:
        raise ValueError("Dependency checksum mismatch")
    return io.BytesIO(data)

def install():
    RUNTIME.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=RUNTIME.parent) as temp:
        target = Path(temp) / "runtime"
        target.mkdir()
        with ZipFile(fetch(WHEEL, bytes.fromhex("fa69c82243e3748caa9676f65124a4f2c03e33b30324ba20d4f7a3d98959c463"), "sha256")) as wheel:
            source = wheel.read("deeppresenter/html2pptx/html2pptx.js").decode()
            # Keep upstream DOM extraction, rasterization and editable element writers.
            # The Windows host supplies the sandboxed page instead of opening a host file.
            source = source[:source.index("async function html2pptx(htmlFile, pres, options = {})")]
            source = source.replace("const { chromium } = require('playwright');", "")
            exports = "extractSlideData, getBodyDimensions, rasterizeGradients, addElements, addBackground"
            (target / "converter.cjs").write_text(source + "\nmodule.exports = {" + exports + "};\n", encoding="utf-8")
            (target / "LICENSE-PPTAgent").write_bytes(wheel.read("pptagent-1.1.37.dist-info/licenses/LICENSE"))
        digest = base64.b64decode("nsNRyq0r2zsG8AcRHWknc9QRA5XCueC7gWMrs+Gx2tlZn9hcl8zudfh00lhJPY1DE7NmZ6bDsT9g2yey8mXljA==")
        with tarfile.open(fileobj=fetch(DRIVER, digest, "sha512"), mode="r:gz") as driver:
            driver.extractall(target, filter="data")
        target.rename(RUNTIME)

if __name__ == "__main__":
    if sys.platform != "win32":
        sys.exit("Run with Windows Python 3.12+")
    if not RUNTIME.exists():
        install()
    STATE.mkdir(parents=True, exist_ok=True)
    config = STATE / "pptagent-windows.json"
    if not config.exists():
        with config.open("x", encoding="utf-8") as out:
            json.dump({"runtime": str(RUNTIME), "secret": secrets.token_hex(32)}, out)
    print("Windows PPTAgent runtime installed")
