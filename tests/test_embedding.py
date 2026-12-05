import base64
import os
import struct
import time

import pytest

import cache
import main
from parsers import awsembedding
from parsers.awsembedding import AWSEmbedding, EmbeddingModel, TokenBucket, WIRE_FORMATS


COHERE = EmbeddingModel.COHERE_EMBED_V4
NOVA = EmbeddingModel.NOVA_2_MULTIMODAL


# ── Model registry ────────────────────────────────────────────────────────────

def test_every_model_declares_a_known_wire_format():
    for model in EmbeddingModel:
        assert model._wire_format in WIRE_FORMATS

def test_every_model_dimension_is_supported():
    for model in EmbeddingModel:
        assert model.dimensions in model.supported_dimensions

def test_list_models_exposes_each_model_by_name():
    names = [m["name"] for m in EmbeddingModel.list_models()]
    assert "cohere-embed-v4" in names
    assert "nova-2-multimodal" in names

def test_cohere_uses_an_inference_profile():
    # The bare model id throttles at ~8 concurrent requests; the profile does not.
    assert COHERE.model_id.startswith(("global.", "us."))


# ── Wire formats ──────────────────────────────────────────────────────────────

def test_cohere_request_sends_a_data_uri_and_image_input_type():
    body = COHERE.build_request("BASE64")
    assert body["images"] == ["data:image/jpeg;base64,BASE64"]
    # Asymmetric with "search_query" used for text; swapping them degrades
    # ranking silently rather than erroring.
    assert body["input_type"] == "image"
    assert body["output_dimension"] == COHERE.dimensions

def test_nova_request_wraps_the_image_in_a_task_envelope():
    body = NOVA.build_request("BASE64")
    assert body["taskType"] == "SINGLE_EMBEDDING"
    params = body["singleEmbeddingParams"]
    assert params["embeddingDimension"] == NOVA.dimensions
    assert params["image"]["source"]["bytes"] == "BASE64"

def test_each_wire_format_reads_back_its_own_response_shape():
    vector = [0.5, -0.5]
    assert COHERE.read_vector({"embeddings": {"float": [vector]}}) == vector
    assert NOVA.read_vector({"embeddings": [{"embedding": vector}]}) == vector
    build, read = WIRE_FORMATS["titan"]
    assert read({"embedding": vector}) == vector


# ── Vector encoding ───────────────────────────────────────────────────────────

def test_vector_is_packed_little_endian_float32():
    # The consumer decodes with PHP unpack("g*"), which is float32 LE, so byte
    # order has to be explicit rather than whatever the host happens to use.
    encoded = AWSEmbedding()._encode_vector([1.0, -2.0, 0.5])
    raw = base64.b64decode(encoded)
    assert len(raw) == 3 * 4
    assert struct.unpack("<3f", raw) == (1.0, -2.0, 0.5)


# ── Token pacing ──────────────────────────────────────────────────────────────

def test_bucket_allows_a_burst_up_to_capacity():
    bucket = TokenBucket(1000)
    started = time.monotonic()
    bucket.reserve(1000)
    assert time.monotonic() - started < 0.1

def test_bucket_blocks_once_the_budget_is_spent():
    # 600 tokens/min refills at 10/sec, so 5 tokens take about half a second.
    bucket = TokenBucket(600)
    bucket.reserve(600)
    started = time.monotonic()
    bucket.reserve(5)
    assert time.monotonic() - started >= 0.3

def test_settle_refunds_an_overestimate():
    bucket = TokenBucket(1000)
    bucket.reserve(500)          # 1000 -> 500
    bucket.settle(reserved=500, actual=100)
    assert bucket.available == pytest.approx(900, abs=1)   # 400 refunded

def test_settle_charges_an_underestimate():
    bucket = TokenBucket(1000)
    bucket.reserve(100)
    bucket.settle(reserved=100, actual=400)
    assert bucket.available == pytest.approx(600, abs=1)

def test_settle_ignores_a_missing_token_count():
    bucket = TokenBucket(1000)
    bucket.reserve(100)
    bucket.settle(reserved=100, actual=None)
    assert bucket.available == pytest.approx(900, abs=1)

def test_only_token_metered_models_get_a_pacer():
    assert awsembedding._get_pacer(COHERE) is not None
    # Nova reports 0 input tokens for images, so pacing it would only slow it down.
    assert awsembedding._get_pacer(NOVA) is None

def test_each_model_gets_its_own_pacer():
    assert awsembedding._get_pacer(COHERE) is awsembedding._get_pacer(COHERE)


# ── Lean cache fetch ──────────────────────────────────────────────────────────

def _write_jpeg(path, size=(40, 30)):
    from PIL import Image
    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.new("RGB", size, (120, 60, 30)).save(path)

def test_lean_fetch_serves_a_local_tier_without_the_original(tmp_path, monkeypatch):
    monkeypatch.setattr(cache, "_local_root", str(tmp_path))
    monkeypatch.setattr(cache, "_s3_bucket", "")
    url = "https://example.org/urn-3:TEST:1"
    domain, basename = cache.cache_names_from_url(url)
    _write_jpeg(cache._local_path("1110", domain, basename))

    result = cache.get_image("https://example.org/full.jpg", url, 30, tiers=["1110"])

    assert result["status"] == "ok"
    assert "1110" in result
    assert "full" not in result          # the whole point: original never fetched
    assert result["_temp_paths"] == []   # local file used in place, not copied

def test_lean_fetch_falls_back_when_the_tier_is_missing(tmp_path, monkeypatch):
    monkeypatch.setattr(cache, "_local_root", str(tmp_path))
    monkeypatch.setattr(cache, "_s3_bucket", "")
    calls = []
    monkeypatch.setattr(cache.requests, "get", lambda *a, **k: calls.append(a) or _fail())

    with pytest.raises(Exception):
        cache.get_image("https://example.org/full.jpg", "https://example.org/urn-3:TEST:2", 30,
                        tiers=["1110"])
    # Fell through to the normal path, which goes to the origin for the original.
    assert calls

def _fail():
    raise RuntimeError("origin fetch attempted")

def test_release_removes_temp_files(tmp_path):
    temp = tmp_path / "grinder-x.jpg"
    temp.write_bytes(b"x")
    cached = {"status": "ok", "_temp_paths": [str(temp)]}
    cache.release(cached)
    assert not temp.exists()
    assert cached["_temp_paths"] == []

def test_release_is_safe_on_a_normal_result():
    cache.release({"status": "ok", "full": {"path": "/nope"}})


# ── Orchestrator wiring ───────────────────────────────────────────────────────

def test_embedding_models_are_listed_as_their_own_services():
    with main.app.test_request_context("/list/services"):
        services = main.list_services()["services"]
    assert "embeddings" in services
    names = [m["name"] for m in services["embeddings"]]
    assert set(names) == main.EMBEDDING_SERVICE_NAMES

def test_hash_and_color_stay_in_other():
    with main.app.test_request_context("/list/services"):
        services = main.list_services()["services"]
    assert [s["name"] for s in services["other"]] == ["hash", "color"]


# ── Timing fields ─────────────────────────────────────────────────────────────

def test_error_results_still_carry_a_pacing_wait():
    # The orchestrator logs pacing_wait unconditionally, so every result shape
    # has to have it, including failures.
    result = AWSEmbedding()._error(COHERE, 400, "boom")
    assert result["pacing_wait"] == 0.0

def test_run_embedding_stamps_runtime_and_tier(monkeypatch):
    stub = {"body": None, "status": 200, "pacing_wait": 0.25}
    monkeypatch.setattr(AWSEmbedding, "fetch", lambda self, path, model: dict(stub))
    image = {}
    main._run_embedding(image, "/nonexistent.jpg", COHERE, "1110")
    result = image["embeddings"][COHERE.name]
    assert result["tier"] == "1110"
    assert result["runtime"] >= 0
    # runtime is wall clock for the whole call; pacing_wait says how much of it
    # was spent waiting on quota rather than embedding.
    assert result["pacing_wait"] == 0.25
