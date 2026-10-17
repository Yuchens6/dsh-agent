"""Operator-only v1.5.7 SDK bridge. No HTTP write endpoint or agent-write tool.

Builds an isolated local-storage release, never mutates a serving workspace.
Failed attempts are retained, not resumed (custom-KG writes are not crash-atomic).
"""
import argparse
import asyncio
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import tempfile
from urllib.parse import urlsplit


def load_json(path, limit=64 * 1024 * 1024):
    path = Path(path)
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError("INVALID_PACKAGE_FILE")
    body = path.read_bytes()
    if len(body) > limit:
        raise ValueError("INVALID_PACKAGE_FILE")
    return json.loads(body), body.rstrip(b"\n")


def verified_package(directory):
    directory = Path(directory)
    if directory.is_symlink():
        raise ValueError("INVALID_PACKAGE_DIRECTORY")
    manifest, _ = load_json(directory / "manifest.json")
    if (manifest.get("format") != "dsh-knowledge-publication"
            or manifest.get("schemaVersion") != 1
            or manifest.get("adapterVersion") != 1
            or manifest.get("lightragVersion") != "1.5.7"):
        raise ValueError("UNSUPPORTED_PACKAGE")
    data = {}
    for name in ("annotation.json", "postgres.json", "lightrag.json", "mapping.json"):
        value, raw = load_json(directory / name)
        if hashlib.sha256(raw).hexdigest() != manifest["files"][name]:
            raise ValueError("PACKAGE_HASH_MISMATCH")
        data[name] = value
    annotation = data["annotation.json"]
    digest = manifest["files"]["annotation.json"]
    corpus_digest = hashlib.sha256(json.dumps({"corpus": annotation["id"]}, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    release = f"kg_{corpus_digest[:16]}_v{annotation['version']}_a1_{digest[:24]}"
    if manifest["digest"] != digest or manifest["releaseId"] != release or data["postgres.json"]["id"] != release:
        raise ValueError("PACKAGE_ID_MISMATCH")
    return manifest, data["lightrag.json"]


def embedding_settings(env):
    url = env.get("KNOWLEDGE_PUBLISH_EMBEDDING_BASE_URL", "")
    parsed = urlsplit(url)
    if (parsed.username or parsed.password or parsed.query or parsed.fragment
            or not parsed.hostname or parsed.scheme not in ("http", "https")
            or (parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"))):
        raise ValueError("INVALID_EMBEDDING_ORIGIN")
    model = env.get("KNOWLEDGE_PUBLISH_EMBEDDING_MODEL", "")
    key = env.get("KNOWLEDGE_PUBLISH_EMBEDDING_API_KEY", "")
    dimension = int(env.get("KNOWLEDGE_PUBLISH_EMBEDDING_DIM", "0"))
    max_tokens = int(env.get("KNOWLEDGE_PUBLISH_EMBEDDING_MAX_TOKENS", "8192"))
    if not model or not key or not 1 <= dimension <= 65536 or not 1 <= max_tokens <= 1000000:
        raise ValueError("MISSING_EMBEDDING_CONFIGURATION")
    return {"base_url": url.rstrip("/"), "model": model, "key": key, "dimension": dimension, "max_tokens": max_tokens}


def config_digest(settings):
    # Credential rotation does not invalidate an otherwise identical index.
    public = {k: v for k, v in settings.items() if k != "key"}
    return hashlib.sha256(json.dumps(public, sort_keys=True).encode()).hexdigest()


async def default_factory(workdir, release_id, settings):
    if importlib.metadata.version("lightrag-hku") != "1.5.7":
        raise ValueError("LIGHTRAG_VERSION_MISMATCH")
    from lightrag import LightRAG
    from lightrag.utils import EmbeddingFunc
    import httpx
    import numpy as np

    async def embed(texts, **_kwargs):
        async with httpx.AsyncClient(timeout=60, follow_redirects=False, trust_env=False) as client:
            response = await client.post(settings["base_url"] + "/embeddings",
                headers={"Authorization": "Bearer " + settings["key"]},
                json={"model": settings["model"], "input": texts})
            response.raise_for_status()
            data = sorted(response.json()["data"], key=lambda row: row["index"])
            if [row["index"] for row in data] != list(range(len(texts))):
                raise ValueError("EMBEDDING_INDEX_MISMATCH")
            array = np.array([row["embedding"] for row in data], dtype=np.float32)
            if array.shape != (len(texts), settings["dimension"]) or not np.isfinite(array).all():
                raise ValueError("EMBEDDING_DIMENSION_MISMATCH")
            return array

    async def no_llm(*_args, **_kwargs):
        raise RuntimeError("ANNOTATED_IMPORT_MUST_NOT_REEXTRACT_OR_GENERATE")

    # Explicit local backends: inherited production DB settings cannot redirect a build.
    rag = LightRAG(working_dir=str(workdir), workspace=release_id,
        kv_storage="JsonKVStorage", graph_storage="NetworkXStorage",
        vector_storage="NanoVectorDBStorage", doc_status_storage="JsonDocStatusStorage",
        llm_model_func=no_llm,
        embedding_func=EmbeddingFunc(embedding_dim=settings["dimension"],
            max_token_size=settings["max_tokens"], func=embed),
        embedding_batch_num=16, embedding_func_max_async=2)
    await rag.initialize_storages()
    return rag


async def verify_graph(rag, data):
    for entity in data["entities"]:
        node = await rag.chunk_entity_relation_graph.get_node(entity["entity_name"])
        if not node or node.get("description") != entity["description"]:
            raise ValueError("ENTITY_READBACK_FAILED")
    for relation in data["relationships"]:
        edge = await rag.chunk_entity_relation_graph.get_edge(relation["src_id"], relation["tgt_id"])
        if not edge or edge.get("description") != relation["description"]:
            raise ValueError("RELATION_READBACK_FAILED")
    for chunk in data["chunks"]:
        chunk_id = "chunk-" + hashlib.md5(chunk["content"].encode()).hexdigest()
        stored = await rag.text_chunks.get_by_id(chunk_id)
        if not stored or stored.get("content") != chunk["content"]:
            raise ValueError("CHUNK_READBACK_FAILED")


async def build_release(directory, state_dir, settings, factory=default_factory):
    manifest, data = verified_package(directory)
    state_dir = Path(state_dir).resolve()
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    builds = state_dir / "builds"
    releases = state_dir / "releases"
    for path in (builds, releases):
        if path.is_symlink():
            raise ValueError("INVALID_STATE_DIRECTORY")
        path.mkdir(exist_ok=True, mode=0o700)
    release = manifest["releaseId"]
    receipt_path = releases / (release + ".json")
    lock = releases / (release + ".lock")
    # Stale lock is intentionally not stolen. Operators must confirm the previous writer exited.
    lock_fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        fingerprint = config_digest(settings)
        if receipt_path.exists():
            receipt, _ = load_json(receipt_path)
            if receipt["digest"] != manifest["digest"] or receipt["embeddingConfigDigest"] != fingerprint:
                raise ValueError("RELEASE_CONFIGURATION_CONFLICT")
            workdir = Path(receipt["workingDir"])
            if workdir.is_symlink() or workdir.resolve().parent != builds.resolve():
                raise ValueError("INVALID_RELEASE_PATH")
            rag = await factory(workdir, release, settings)
            try:
                await verify_graph(rag, data)
            finally:
                await rag.finalize_storages()
            return {**receipt, "unchanged": True}
        workdir = Path(tempfile.mkdtemp(prefix=release + "-", dir=builds))
        rag = await factory(workdir, release, settings)
        try:
            await rag.ainsert_custom_kg(data, full_doc_id=release)
        finally:
            await rag.finalize_storages()
        # Reopen after flushing: don't accept a merely in-memory graph as a persisted release.
        rag = await factory(workdir, release, settings)
        try:
            await verify_graph(rag, data)
        finally:
            await rag.finalize_storages()
        receipt = {"backend": "lightrag", "state": "verified", "releaseId": release,
            "digest": manifest["digest"], "embeddingConfigDigest": fingerprint,
            "workingDir": str(workdir), "workspace": release, "sdkVersion": "1.5.7"}
        receipt_fd, pending = tempfile.mkstemp(prefix=release + "-", suffix=".pending", dir=releases)
        with os.fdopen(receipt_fd, "w", encoding="utf-8") as handle:
            json.dump(receipt, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(pending, receipt_path)
        return {**receipt, "unchanged": False}
    finally:
        os.close(lock_fd)
        lock.unlink()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", required=True)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--allow-embedding-egress", action="store_true")
    args = parser.parse_args()
    try:
        if not args.allow_embedding_egress:
            raise ValueError("EMBEDDING_EGRESS_NOT_APPROVED")
        # Hash-check before importing upstream modules or contacting providers.
        verified_package(args.package)
        settings = embedding_settings(os.environ)
        result = asyncio.run(build_release(args.package, args.state_dir, settings))
        print(json.dumps({"complete": True, "releaseId": result["releaseId"], "unchanged": result["unchanged"]}))
    except Exception:
        # No raw upstream errors: they may contain private input or credential URLs.
        print(json.dumps({"complete": False, "code": "LIGHTRAG_PUBLICATION_FAILED"}))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
