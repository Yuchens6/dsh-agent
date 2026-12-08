"""Standard-library transport test; no model, browser or Linux runtime required."""
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
import urllib.request
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("visual_bridge", Path(__file__).resolve().parents[1] / "dsh-agent-presentation/scripts/visual_bridge.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class TransportTest(unittest.TestCase):
    def test_native_reviewer_transport_and_evidence(self):
        with tempfile.TemporaryDirectory() as folder:
            workspace = Path(folder)
            slide = workspace / "slides/slide01.html"
            verdict = {"verdict": "pass", "summary": "Readable", "issues": []}
            result = {"choices": [{"message": {"content": json.dumps(verdict)}}]}
            recorded = []
            core = types.SimpleNamespace(slide_files=lambda _: [slide], record_slide_review=lambda *args: recorded.append(args))
            def native_reviewer(config, paths, context):
                self.assertEqual(paths, [workspace / "qa/slides/slide01.jpg"])
                self.assertIn("slide 1", context)
                self.assertEqual(os.environ[config["visual"]["api_key_env"]], "broker-managed")
                request = urllib.request.Request(config["visual"]["base_url"] + "/chat/completions",
                    data=b'{"model":"platform-visual","messages":[]}', headers={"Authorization": "Bearer broker-managed"})
                with urllib.request.urlopen(request, timeout=300) as response:
                    return json.loads(json.loads(response.read())["choices"][0]["message"]["content"])
            visual = types.SimpleNamespace(urllib=types.SimpleNamespace(request=urllib.request), review_images=native_reviewer)
            output = io.StringIO()
            stdin = types.SimpleNamespace(buffer=io.BytesIO((json.dumps(result)+"\n").encode()))
            original = urllib.request.urlopen
            with patch.object(bridge.sys, "stdin", stdin), patch.object(bridge.sys, "stdout", output):
                bridge.review_slides(core, visual, workspace)
            self.assertIs(urllib.request.urlopen, original)
            self.assertNotIn("broker-managed", output.getvalue())
            self.assertNotIn("Authorization", output.getvalue())
            self.assertTrue(output.getvalue().startswith("DSH_VISUAL_REQUEST "))
            self.assertEqual(recorded[0][1:], ("slides/slide01.html", "pass", "Readable", [], "text"))


if __name__ == "__main__":
    unittest.main()
