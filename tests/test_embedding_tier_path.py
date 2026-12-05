"""End-to-end coverage for the embedding-only "scaled tier only" path.

These tests drive the real ``/extract`` endpoint (Flask test client) with IIIF,
origin and S3 calls mocked, and assert the acceptance contract:

* an embedding-only request reports the tier/width/height of the image that was
  actually analysed and ``scalefactor = full_width / analysed_width``;
* a tier pulled from S3 on the lean path lives only in a temp file and is
  deleted when the request ends -- including when the request raises;
* a fresh tier already in the local cache tree is reused in place and left;
* when the tier exists in neither local disk nor S3, the normal path downloads
  the original and *generates* the requested tier (even if it is absent from
  ``IMAGE_CACHE_SIZES``), and the response still describes that tier;
* a mixed request (embedding + hash) keeps the original full-size behaviour:
  the original is fetched and cached and hash/embedding use the full image in
  the test cache configuration.

All cache location/configuration is patched on the live ``cache`` module that
``main`` imported, so no ``importlib.reload`` or process environment is needed.
"""

import datetime
import io
import os
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from PIL import Image
from botocore.exceptions import ClientError

import cache
import main
from parsers import awsembedding


BASE_URL = "https://iiif.example.org/collection/item-68754"
INFO_URL = f"{BASE_URL}/info.json"
FULL_URL = f"{BASE_URL}/full/full/0/default.jpg"
COHERE = awsembedding.EmbeddingModel.COHERE_EMBED_V4.name  # "cohere-embed-v4"


# ── helpers / fixtures ────────────────────────────────────────────────────────

def _jpeg_bytes(size=(2220, 2220), color=(180, 60, 60)):
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _domain_basename():
    return cache.cache_names_from_url(BASE_URL)


def _cache_file(root, tier):
    domain, basename = _domain_basename()
    return root / tier / domain / f"{basename}.jpg"


def _s3_mock(tier_bytes=b"", *, missing=False, corrupt_tier=False):
    """Mock S3 client.

    ``missing`` makes every HeadObject 404. ``corrupt_tier`` makes the 1110
    object download as non-image bytes while full-key gets NoSuchKey, so the
    lean probe's Image.open fails and the normal fallback must repair it.
    """
    mock = MagicMock()
    not_found = ClientError(
        {"Error": {"Code": "404", "Message": "NotFound"}}, "HeadObject"
    )

    if missing:
        mock.head_object.side_effect = not_found
        return mock

    recent = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=30)
    mock.head_object.return_value = {"LastModified": recent}

    if corrupt_tier:
        def _get_object(Bucket, Key):
            # Key looks like "<tier>/<domain>/<basename>.jpg" (plus optional
            # prefix); match the first path segment rather than a substring.
            tier_part = Key.lstrip("/").split("/", 1)[0]
            if tier_part == "1110":
                return {"Body": io.BytesIO(b"this is not a jpeg")}
            raise ClientError(
                {"Error": {"Code": "NoSuchKey", "Message": "NotFound"}}, "GetObject"
            )
        mock.get_object.side_effect = _get_object
    else:
        mock.get_object.return_value = {"Body": io.BytesIO(tier_bytes)}
    return mock


@pytest.fixture()
def flask_client(app):
    return app.test_client()


@pytest.fixture()
def sandbox(tmp_path, monkeypatch):
    """Point the live cache module at a per-test empty tree and pin config."""
    root = tmp_path / "cache-tree"
    monkeypatch.setattr(cache, "_local_root", str(root))
    monkeypatch.setattr(cache, "_s3_bucket", "")
    monkeypatch.setattr(cache, "CACHE_DAYS", 30)
    # The conftest-style test default is sizes="full"; the embedding tier is
    # intentionally NOT in the configured sizes for the fallback tests.
    monkeypatch.setattr(cache, "CACHE_SIZES", ["full"])
    monkeypatch.setattr(main, "EMBEDDING_TIER", "1110")
    return SimpleNamespace(root=root, cache=cache)


@pytest.fixture()
def temp_spy(monkeypatch):
    """Record every temp file mkstemp creates via the cache module."""
    created = []
    real_mkstemp = cache.tempfile.mkstemp

    def _spy_mkstemp(*args, **kwargs):
        fd, path = real_mkstemp(*args, **kwargs)
        created.append(path)
        return fd, path

    monkeypatch.setattr(cache.tempfile, "mkstemp", _spy_mkstemp)
    return created


@pytest.fixture()
def fake_embedding(monkeypatch):
    """Replace the Bedrock call; record which file the embedder actually read."""
    calls = []

    def _fake_fetch(self, photo_file, model, *args, **kwargs):
        calls.append({
            "path": photo_file,
            "exists": os.path.exists(photo_file),
            "model": model.name,
        })
        return {
            "body": {"dtype": "float32", "encoding": "base64", "vector": "AA=="},
            "model": model.model_id,
            "provider": model.provider,
            "dimensions": model.dimensions,
            "input_tokens": 6280,
            "status": 200,
            "full": None,
            "pacing_wait": 0.0,
        }

    monkeypatch.setattr(awsembedding.AWSEmbedding, "fetch", _fake_fetch)
    return calls


def _extract(flask_client, services=COHERE):
    return flask_client.get(
        "/extract", query_string={"url": BASE_URL, "services": services}
    )


def _assert_geometry(data, tier, width, height, full_width):
    assert data["status"] == "ok"
    assert data["tier"] == tier
    assert data["width"] == width
    assert data["height"] == height
    assert data["widthFull"] == full_width
    assert data["scalefactor"] == pytest.approx(full_width / width)
    emb = data["embeddings"][COHERE]
    assert emb["tier"] == tier
    assert emb["status"] == 200


# ── 1. Embedding-only, tier in S3: temp file only, no cache-tree pollution ────

def test_embedding_only_s3_tier_uses_temp_and_leaves_no_cache_files(
    flask_client, sandbox, temp_spy, fake_embedding, requests_mock, monkeypatch
):
    tier_bytes = _jpeg_bytes((1110, 800))
    mock_s3 = _s3_mock(tier_bytes)
    monkeypatch.setattr(sandbox.cache, "_s3_bucket", "test-bucket")
    monkeypatch.setattr(sandbox.cache, "_s3_client", lambda: mock_s3)

    requests_mock.get(INFO_URL, json={"width": 2550, "height": 2000})
    # The lean path must never request the multi-megabyte original.
    requests_mock.get(FULL_URL, exc=RuntimeError("original fetched on lean path"))

    resp = _extract(flask_client)
    assert resp.status_code == 200
    data = resp.get_json()
    _assert_geometry(data, "1110", 1110, 800, 2550)

    # The embedder read the S3-downloaded temp image while it was alive.
    assert len(fake_embedding) == 1
    record = fake_embedding[0]
    assert record["model"] == COHERE
    assert record["exists"] is True
    temp_path = os.path.normpath(record["path"])
    cache_root = os.path.normcase(os.path.abspath(str(sandbox.root)))
    assert not os.path.normcase(os.path.abspath(temp_path)).startswith(cache_root + os.sep)

    # Acceptance: the temp file is gone after the request...
    assert not os.path.exists(record["path"])
    assert temp_spy, "lean S3 path should have created exactly one temp file"
    assert all(not os.path.exists(p) for p in temp_spy)

    # ...and nothing was written into the local cache tree (the root was never
    # even created, because the lean probe does not mkdir).
    assert not sandbox.root.exists()

    # Only the tier object was touched in S3; the original URL was never called.
    assert mock_s3.head_object.call_count == 1
    assert mock_s3.get_object.call_count == 1


# ── 2. Embedding-only, fresh local tier: reused in place, not deleted ─────────

def test_embedding_only_reuses_fresh_local_tier_in_place(
    flask_client, sandbox, temp_spy, fake_embedding, requests_mock
):
    tier_path = _cache_file(sandbox.root, "1110")
    tier_path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (1110, 800), color=(30, 90, 160)).save(tier_path, format="JPEG")

    requests_mock.get(INFO_URL, json={"width": 2550, "height": 2000})
    requests_mock.get(FULL_URL, exc=AssertionError("original fetched despite local tier"))

    resp = _extract(flask_client)
    assert resp.status_code == 200
    data = resp.get_json()
    _assert_geometry(data, "1110", 1110, 800, 2550)

    # The pre-existing cache file is the very file the embedder read...
    assert os.path.normpath(fake_embedding[0]["path"]) == os.path.normpath(str(tier_path))
    # ...it is still there after the request (release only deletes temp paths)...
    assert tier_path.is_file()
    # ...and no temp files were involved.
    assert temp_spy == []

    jpgs = list(sandbox.root.rglob("*.jpg"))
    assert jpgs == [tier_path]
    assert not _cache_file(sandbox.root, "full").exists()


# ── 3. Tier missing locally and in S3 (no bucket): fallback generates it ───────

def test_missing_tier_falls_back_to_generation_and_reports_tier(
    flask_client, sandbox, temp_spy, fake_embedding, requests_mock
):
    requests_mock.get(INFO_URL, json={"width": 2220, "height": 2220})
    full_matcher = requests_mock.get(FULL_URL, content=_jpeg_bytes((2220, 2220)))

    resp = _extract(flask_client)
    assert resp.status_code == 200
    data = resp.get_json()

    # The response must describe the GENERATED 1110 tier, not the original.
    _assert_geometry(data, "1110", 1110, 1110, 2220)

    domain, basename = _domain_basename()
    tier_path = _cache_file(sandbox.root, "1110")
    full_path = _cache_file(sandbox.root, "full")

    # Normal path fetched the original once and generated the requested tier
    # even though CACHE_SIZES is pinned to ["full"].
    assert full_matcher.call_count == 1
    assert full_path.is_file()
    assert tier_path.is_file()
    with Image.open(tier_path) as im:
        assert im.size == (1110, 1110)

    # The embedder analysed the generated tier in the cache tree.
    assert os.path.normpath(fake_embedding[0]["path"]) == os.path.normpath(str(tier_path))
    assert fake_embedding[0]["exists"] is True

    # Generated cache entries are kept (normal path), and no lean temp was used.
    assert temp_spy == []
    rel_parts = {p.relative_to(sandbox.root).parts for p in sandbox.root.rglob("*.jpg")}
    assert ("full", domain, f"{basename}.jpg") in rel_parts
    assert ("1110", domain, f"{basename}.jpg") in rel_parts


# ── 4. Tier absent from S3 too (404): same generation fallback ───────────────

def test_s3_404_tier_falls_back_to_origin_generation(
    flask_client, sandbox, temp_spy, fake_embedding, requests_mock, monkeypatch
):
    mock_s3 = _s3_mock(b"", missing=True)
    monkeypatch.setattr(sandbox.cache, "_s3_bucket", "cache-bucket")
    monkeypatch.setattr(sandbox.cache, "_s3_client", lambda: mock_s3)

    requests_mock.get(INFO_URL, json={"width": 2220, "height": 2220})
    full_matcher = requests_mock.get(FULL_URL, content=_jpeg_bytes((2220, 2220)))

    resp = _extract(flask_client)
    assert resp.status_code == 200
    data = resp.get_json()
    _assert_geometry(data, "1110", 1110, 1110, 2220)

    assert full_matcher.call_count == 1
    assert _cache_file(sandbox.root, "full").is_file()
    assert _cache_file(sandbox.root, "1110").is_file()
    assert os.path.normpath(fake_embedding[0]["path"]) == \
        os.path.normpath(str(_cache_file(sandbox.root, "1110")))
    assert temp_spy == []


# ── 5. Mixed request (embedding + hash): unchanged full-size behaviour ────────

def test_mixed_embedding_and_hash_still_uses_full_image(
    flask_client, sandbox, fake_embedding, requests_mock, monkeypatch
):
    hash_paths = []
    real_run_hash = main._run_hash

    def _spy_run_hash(image, image_local_path):
        hash_paths.append(image_local_path)
        return real_run_hash(image, image_local_path)

    monkeypatch.setattr(main, "_run_hash", _spy_run_hash)

    requests_mock.get(INFO_URL, json={"width": 256, "height": 256})
    full_matcher = requests_mock.get(FULL_URL, content=_jpeg_bytes((256, 256)))

    resp = flask_client.get(
        "/extract", query_string={"url": BASE_URL, "services": f"{COHERE},hash"}
    )
    assert resp.status_code == 200
    data = resp.get_json()
    assert data["status"] == "ok"

    # Geometry and tier label describe the full image.
    assert data["tier"] == "full"
    assert (data["width"], data["height"]) == (256, 256)
    assert data["scalefactor"] == pytest.approx(1.0)

    # The hash service really ran (real imagehash) on the cached original.
    assert data["hashes"]["average"]
    full_path = _cache_file(sandbox.root, "full")
    assert os.path.normpath(hash_paths[0]) == os.path.normpath(str(full_path))

    # With CACHE_SIZES=["full"] the normal pass has no 1110 variant, so the
    # embedding keeps the historical full-image choice.
    emb = data["embeddings"][COHERE]
    assert emb["tier"] == "full"
    assert os.path.normpath(fake_embedding[0]["path"]) == os.path.normpath(str(full_path))

    # The original was fetched once and cached; the lean tier-only tree was not
    # created.
    assert full_matcher.call_count == 1
    assert full_path.is_file()
    assert not (sandbox.root / "1110").exists()


# ── 6. Exception after the lean temp tier is acquired: temp is cleaned up ─────

def test_exception_mid_request_deletes_lean_temp_files(
    flask_client, sandbox, temp_spy, fake_embedding, requests_mock, monkeypatch
):
    tier_bytes = _jpeg_bytes((1110, 800))
    mock_s3 = _s3_mock(tier_bytes)
    monkeypatch.setattr(sandbox.cache, "_s3_bucket", "test-bucket")
    monkeypatch.setattr(sandbox.cache, "_s3_client", lambda: mock_s3)

    # Valid IIIF info.json but no width/height: building scalefactor raises
    # KeyError after the lean S3 tier has been downloaded to a temp file.
    requests_mock.get(INFO_URL, json={"@context": "http://iiif.io/api/image/2/context.json"})
    requests_mock.get(FULL_URL, exc=RuntimeError("original fetched on lean path"))

    # TESTING=True makes Flask re-raise the unhandled exception to the client;
    # process_image's finally must have released the temp file first.
    with pytest.raises(KeyError):
        _extract(flask_client)

    assert temp_spy, "the lean S3 path should have created a temp file"
    assert len(temp_spy) == 1
    assert all(not os.path.exists(p) for p in temp_spy)
    assert not sandbox.root.exists()
    assert fake_embedding == []  # failure occurred before embedding dispatch


# ── 7. Cache-level contract: requested tier is generated outside CACHE_SIZES ──

def test_get_image_generates_requested_tier_not_in_configured_sizes(
    tmp_path, monkeypatch, requests_mock
):
    monkeypatch.setattr(cache, "_local_root", str(tmp_path / "cache-tree"))
    monkeypatch.setattr(cache, "_s3_bucket", "")
    monkeypatch.setattr(cache, "CACHE_DAYS", 30)
    monkeypatch.setattr(cache, "CACHE_SIZES", ["full"])
    requests_mock.get(FULL_URL, content=_jpeg_bytes((2220, 2220)))

    result = cache.get_image(FULL_URL, BASE_URL, 30, tiers=["1110"])

    assert result["status"] == "ok"
    assert "full" in result and "1110" in result
    assert result["1110"]["width"] == 1110
    assert result["1110"]["height"] == 1110
    # Normal-path generated tier is a real cache-tree file and release is a
    # no-op for it (it has no temp paths).
    assert os.path.isfile(result["1110"]["path"])
    cache.release(result)
    assert os.path.isfile(result["1110"]["path"])


# ── 8. Corrupt S3 tier on the lean path: temp removed, fallback repairs ────────

def test_corrupt_lean_s3_temp_is_removed_and_tier_is_regenerated(
    tmp_path, monkeypatch, requests_mock
):
    monkeypatch.setattr(cache, "_local_root", str(tmp_path / "cache-tree"))
    monkeypatch.setattr(cache, "_s3_bucket", "cache-bucket")
    monkeypatch.setattr(cache, "CACHE_DAYS", 30)
    monkeypatch.setattr(cache, "CACHE_SIZES", ["full"])

    created_temp = []
    real_mkstemp = cache.tempfile.mkstemp

    def _spy_mkstemp(*args, **kwargs):
        fd, path = real_mkstemp(*args, **kwargs)
        created_temp.append(path)
        return fd, path

    monkeypatch.setattr(cache.tempfile, "mkstemp", _spy_mkstemp)
    monkeypatch.setattr(cache, "_s3_client", lambda: _s3_mock(b"", corrupt_tier=True))

    requests_mock.get(FULL_URL, content=_jpeg_bytes((2220, 2220)))

    result = cache.get_image(FULL_URL, BASE_URL, 30, tiers=["1110"])

    assert result["status"] == "ok"
    assert "1110" in result
    with Image.open(result["1110"]["path"]) as im:
        assert im.size == (1110, 1110)
    # The corrupt lean temp file was deleted by the partial-result release...
    assert created_temp
    assert all(not os.path.exists(p) for p in created_temp)
    # ...and the repaired tier lives in the cache tree.
    assert os.path.isfile(result["1110"]["path"])
