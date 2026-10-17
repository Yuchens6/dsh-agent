"""Offline bridge contracts; fake SDK persists data, never calls any provider."""
import argparse
import asyncio
import contextlib
import hashlib
import importlib.util
import json
import io
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

parser = argparse.ArgumentParser()
parser.add_argument("--package", required=True)
arguments, remaining = parser.parse_known_args()
PACKAGE = Path(arguments.package)
SCRIPT = Path(__file__).resolve().parent.parent / "dsh-agent-knowledge/scripts/publish_lightrag.py"
spec = importlib.util.spec_from_file_location("bridge", SCRIPT)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
SETTINGS = {"base_url": "http://127.0.0.1:9999/v1", "model": "fake-model", "key": "fake-sensitive-token", "dimension": 3, "max_tokens": 8192}


class FakeStore:
    def __init__(self, rag):
        self.rag = rag

    async def get_node(self, name):
        return next((row for row in self.rag.data.get("entities", []) if row["entity_name"] == name), None)

    async def get_edge(self, source, target):
        return next((row for row in self.rag.data.get("relationships", []) if row["src_id"] == source and row["tgt_id"] == target), None)

    async def get_by_id(self, key):
        return next((row for row in self.rag.data.get("chunks", []) if "chunk-" + hashlib.md5(row["content"].encode()).hexdigest() == key), None)


class FakeRag:
    inserts = 0
    fail = False
    corrupt = False

    def __init__(self, directory):
        self.file = Path(directory) / "fake-store.json"
        self.data = json.loads(self.file.read_text(encoding="utf-8")) if self.file.exists() else {}
        self.chunk_entity_relation_graph = FakeStore(self)
        self.text_chunks = FakeStore(self)

    async def ainsert_custom_kg(self, data, full_doc_id):
        FakeRag.inserts += 1
        self.data = data
        if FakeRag.corrupt:
            self.data = {**data, "entities": []}
        if FakeRag.fail:
            raise RuntimeError("synthetic-partial-write")

    async def finalize_storages(self):
        self.file.write_text(json.dumps(self.data), encoding="utf-8")


async def fake_factory(directory, release, settings):
    return FakeRag(directory)


class Contracts(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="dsh-bridge-contract-")
        self.state = Path(self.temporary.name)
        FakeRag.inserts = 0
        FakeRag.fail = False
        FakeRag.corrupt = False

    def tearDown(self):
        self.temporary.cleanup()

    async def build(self, settings=SETTINGS):
        return await bridge.build_release(PACKAGE, self.state, settings, fake_factory)

    async def test_persisted_idempotent_release(self):
        first = await self.build()
        second = await self.build()
        self.assertFalse(first["unchanged"])
        self.assertTrue(second["unchanged"])
        self.assertEqual(FakeRag.inserts, 1)
        self.assertNotIn("fake-sensitive-token", json.dumps(first))
        self.assertEqual(Path(first["workingDir"]).parent, self.state / "builds")

    async def test_partial_failure_never_reuses_build(self):
        FakeRag.fail = True
        with self.assertRaises(RuntimeError):
            await self.build()
        self.assertFalse(list((self.state / "releases").glob("*.json")))
        old = list((self.state / "builds").iterdir())
        FakeRag.fail = False
        result = await self.build()
        self.assertNotEqual(Path(result["workingDir"]), old[0])
        self.assertTrue(old[0].exists())

    async def test_readback_failure_cannot_publish(self):
        FakeRag.corrupt = True
        with self.assertRaisesRegex(ValueError, "ENTITY_READBACK_FAILED"):
            await self.build()
        self.assertFalse(list((self.state / "releases").glob("*.json")))

    async def test_configuration_conflict(self):
        await self.build()
        with self.assertRaisesRegex(ValueError, "CONFIGURATION_CONFLICT"):
            await self.build({**SETTINGS, "model": "different"})
        self.assertEqual(FakeRag.inserts, 1)

    async def test_lock_not_stolen(self):
        manifest, _ = bridge.verified_package(PACKAGE)
        releases = self.state / "releases"
        releases.mkdir()
        lock = releases / (manifest["releaseId"] + ".lock")
        lock.write_text("other-writer", encoding="utf-8")
        with self.assertRaises(FileExistsError):
            await self.build()
        self.assertEqual(lock.read_text(), "other-writer")
        self.assertEqual(FakeRag.inserts, 0)

    async def test_tamper_rejected(self):
        copied = self.state / "copied"
        shutil.copytree(PACKAGE, copied)
        (copied / "lightrag.json").write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "HASH_MISMATCH"):
            bridge.verified_package(copied)

    async def test_sdk_version_pinned_before_import(self):
        with patch.object(bridge.importlib.metadata, "version", return_value="0.0.0"):
            with self.assertRaisesRegex(ValueError, "VERSION_MISMATCH"):
                await bridge.default_factory(self.state, "unused", SETTINGS)

    def test_embedding_configuration(self):
        env = {"KNOWLEDGE_PUBLISH_EMBEDDING_" + key: value for key, value in {
            "BASE_URL": "https://example.invalid/v1", "MODEL": "test", "API_KEY": "test", "DIM": "3"}.items()}
        self.assertEqual(bridge.embedding_settings(env)["dimension"], 3)
        for url in ("http://example.invalid/v1", "https://name:secret@example.invalid", "https://example.invalid?key=secret", "file:///tmp"):
            with self.assertRaises(ValueError):
                bridge.embedding_settings({**env, "KNOWLEDGE_PUBLISH_EMBEDDING_BASE_URL": url})

    def test_cli_refuses_egress_without_explicit_flag(self):
        output = io.StringIO()
        with patch.object(sys, "argv", [str(SCRIPT), "--package", str(PACKAGE), "--state-dir", str(self.state)]):
            with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as failure:
                bridge.main()
        self.assertEqual(failure.exception.code, 1)
        self.assertFalse(json.loads(output.getvalue())["complete"])
        self.assertFalse(list(self.state.iterdir()))


if __name__ == "__main__":
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    outcome = unittest.main(argv=[sys.argv[0], *remaining], exit=False)
    if not outcome.result.wasSuccessful():
        raise SystemExit(1)
    print("bridge-contracts-passed")
