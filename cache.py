import os
import re
import tempfile
import time
import logging
import datetime

logger = logging.getLogger(__name__)
import requests
from urllib.parse import urlparse
from PIL import Image
from dotenv import load_dotenv

load_dotenv()

CACHE_DAYS  = int(os.getenv("IMAGE_CACHE_DAYS", "30"))
_local_root = os.getenv("IMAGE_CACHE_DIR") or os.path.dirname(os.path.realpath(__file__)) + "/temp"
_s3_bucket  = os.getenv("IMAGE_CACHE_S3_BUCKET", "")
_s3_prefix  = os.getenv("IMAGE_CACHE_S3_PREFIX", "")

USER_AGENT = os.getenv("USER_AGENT", "data-grinder/1.0")

_s3 = None


def _parse_sizes(raw):
    sizes = []
    for s in raw.split(","):
        s = s.strip()
        if s:
            sizes.append(s)
    if "full" not in sizes:
        sizes.insert(0, "full")
    return sizes


# e.g. ["full", "1110", "512"] — always includes "full"
CACHE_SIZES = _parse_sizes(os.getenv("IMAGE_CACHE_SIZES", "full"))


def _s3_client():
    global _s3
    if _s3 is None:
        import boto3
        _s3 = boto3.client(
            "s3",
            region_name=os.getenv("AWS_REGION"),
            aws_access_key_id=os.getenv("AWS_ACCESS_KEY"),
            aws_secret_access_key=os.getenv("AWS_SECRET_ACCESS_KEY"),
        )
    return _s3


def cache_names_from_url(input_url):
    """Return (domain, basename) derived from the IIIF input URL."""
    parsed = urlparse(input_url)
    domain = parsed.netloc
    last_segment = [s for s in parsed.path.split("/") if s][-1] if parsed.path else "image"
    basename = re.sub(r"[^a-zA-Z0-9._-]", "_", last_segment)
    return domain, basename


def _tier_path(tier, domain, basename):
    """Path a tier file would occupy, without creating parent directories.

    The lean lookup probes this path before deciding where the image comes
    from. Using ``_local_path`` here would mkdir the cache tree even on the
    path where the tier is served from an S3 temp file, leaving empty
    ``<tier>/<domain>`` directories behind and polluting the cache tree.
    """
    return os.path.join(_local_root, tier, domain, basename + ".jpg")


def _local_path(tier, domain, basename):
    path = _tier_path(tier, domain, basename)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def _s3_key(tier, domain, basename):
    return f"{_s3_prefix}{tier}/{domain}/{basename}.jpg"


def _s3_age_seconds(client, key):
    from botocore.exceptions import ClientError
    try:
        head = client.head_object(Bucket=_s3_bucket, Key=key)
        age = (datetime.datetime.now(datetime.timezone.utc) - head["LastModified"]).total_seconds()
        return age
    except ClientError as e:
        if e.response["Error"]["Code"] in ("404", "NoSuchKey"):
            return float("inf")
        logger.warning("S3 head_object failed for %s: %s", key, e)
        return float("inf")


def _s3_download(client, key, local_path):
    from botocore.exceptions import ClientError
    try:
        response = client.get_object(Bucket=_s3_bucket, Key=key)
        with open(local_path, "wb") as f:
            f.write(response["Body"].read())
        return True
    except ClientError as e:
        logger.warning("S3 get_object failed for %s: %s", key, e)
        return False


def _s3_upload(client, key, local_path):
    from botocore.exceptions import ClientError
    try:
        with open(local_path, "rb") as f:
            client.put_object(Bucket=_s3_bucket, Key=key, Body=f)
    except ClientError as e:
        logger.warning("S3 put_object failed for %s: %s", key, e)


def _is_fresh(path, cache_days):
    return os.path.exists(path) and (time.time() - os.path.getmtime(path)) < cache_days * 86400


def _serve_tiers_without_full(domain, basename, tiers, cache_days):
    """Try to satisfy `tiers` without touching the full-size image.

    Scaled tiers are normally derived from the full image, so asking for a small
    one still drags down the large one — around 2.9 MB per image instead of
    136 KB, which is the difference between a feasible bulk run and an infeasible
    one. When a caller only needs a scaled tier and that tier is already cached
    locally or in S3, there is no reason to fetch the original at all.

    A tier pulled from S3 here is written to a temp file rather than into the
    cache tree. The cache tree has no eviction, so a bulk run that populated it
    would fill the host's disk; temp files let the caller release them. A tier
    already fresh on local disk is used in place and left alone.

    Returns a result dict, or None if any requested tier could not be served
    without the full image — in which case the caller falls back to the normal
    path.
    """
    served = {"status": "ok", "_temp_paths": []}

    for tier in tiers:
        local_path = _tier_path(tier, domain, basename)

        if _is_fresh(local_path, cache_days):
            path = local_path
        elif _s3_bucket:
            client = _s3_client()
            key = _s3_key(tier, domain, basename)
            if _s3_age_seconds(client, key) >= cache_days * 86400:
                return _release_temp(served)
            fd, path = tempfile.mkstemp(prefix="grinder-", suffix=".jpg")
            os.close(fd)
            if not _s3_download(client, key, path):
                os.unlink(path)
                return _release_temp(served)
            served["_temp_paths"].append(path)
        else:
            return _release_temp(served)

        try:
            with Image.open(path) as im:
                served[tier] = {"path": path, "width": im.width, "height": im.height}
        except Exception:
            logger.warning("Corrupt cached image for lean fetch, falling back: %s", path)
            return _release_temp(served)

    return served


def _release_temp(served):
    """Delete any temp files recorded on a partial lean result. Always None."""
    for path in served.get("_temp_paths", []):
        try:
            os.unlink(path)
        except OSError:
            pass
    return None


def release(cached):
    """Delete temp files held by a result from get_image(..., tiers=[...]).

    Safe to call on any result, including ones from the normal path, which hold
    no temp files.
    """
    if cached:
        for path in cached.get("_temp_paths", []):
            try:
                os.unlink(path)
            except OSError:
                pass
        cached["_temp_paths"] = []


def _ensure_scaled_tier(full_im, size_str, domain, basename, cache_days):
    """Make one scaled tier exist in the cache tree and be readable.

    Lookup order for the tier file: fresh local copy → fresh S3 object restored
    into the cache tree → generate from the open full image and upload to S3.
    A fresh-but-corrupt local file is removed and regenerated once.

    Returns ``{"path", "width", "height"}`` or None if the tier could not be
    produced. Unlike the lean path this always writes into the cache tree: it
    is the normal generation path, used when the tier was not available lean.
    """
    try:
        size = int(size_str)
    except (TypeError, ValueError):
        logger.warning("Skipping non-numeric cache tier %r", size_str)
        return None

    path = _local_path(size_str, domain, basename)

    def _read_dims():
        with Image.open(path) as scaled_im:
            return scaled_im.width, scaled_im.height

    if not _is_fresh(path, cache_days):
        restored = False
        if _s3_bucket:
            client = _s3_client()
            key = _s3_key(size_str, domain, basename)
            if _s3_age_seconds(client, key) < cache_days * 86400:
                restored = _s3_download(client, key, path)
        if not restored:
            scaled = full_im.copy()
            scaled.thumbnail((size, size), Image.LANCZOS)
            scaled.save(path)
            scaled.close()
            if _s3_bucket:
                _s3_upload(_s3_client(), _s3_key(size_str, domain, basename), path)

    try:
        width, height = _read_dims()
    except Exception:
        logger.warning("Corrupt cached scaled image, regenerating: %s", path)
        try:
            os.remove(path)
        except OSError:
            pass
        scaled = full_im.copy()
        scaled.thumbnail((size, size), Image.LANCZOS)
        scaled.save(path)
        scaled.close()
        if _s3_bucket:
            _s3_upload(_s3_client(), _s3_key(size_str, domain, basename), path)
        try:
            width, height = _read_dims()
        except Exception:
            logger.warning("Could not produce cache tier %s at %s", size_str, path)
            return None

    return {"path": path, "width": width, "height": height}


def get_image(download_url, input_url, cache_days, tiers=None):
    """Download and cache all size variants. Returns a dict keyed by tier name.

    On success:
        {
            "status": "ok",
            "full":  {"path": "...", "width": 5000, "height": 4000},
            "1110":  {"path": "...", "width": 1110, "height":  888},
            "512":   {"path": "...", "width":  512, "height":  410},
        }
    On failure:
        {"status": "bad"}

    `tiers` names the only tiers the caller needs. When it is given and excludes
    "full", and every named tier can be served from local disk or S3, the full
    image is never fetched and the result contains only those tiers — see
    _serve_tiers_without_full. Pass the result to release() afterwards. Leaving
    `tiers` as None preserves the original behaviour exactly.

    If a named tier cannot be served lean (missing locally and in S3, stale, or
    corrupt), the normal path runs: it fetches/caches the full image and then
    *generates every named tier from it*, whether or not that tier is listed in
    CACHE_SIZES. The result therefore always contains the requested scaled tier
    on success; callers never have to fall back to analysing the original under
    a scaled tier's label.
    """
    domain, basename = cache_names_from_url(input_url)
    result = {"status": "bad"}

    if tiers and "full" not in tiers:
        lean = _serve_tiers_without_full(domain, basename, tiers, cache_days)
        if lean:
            return lean

    # ── Full-size: local → S3 → origin ──────────────────────────────────────
    full_path = _local_path("full", domain, basename)

    if not _is_fresh(full_path, cache_days):
        if _s3_bucket:
            client = _s3_client()
            if _s3_age_seconds(client, _s3_key("full", domain, basename)) < cache_days * 86400:
                _s3_download(client, _s3_key("full", domain, basename), full_path)

        if not _is_fresh(full_path, cache_days):
            try:
                r = requests.get(download_url, headers={"User-Agent": USER_AGENT}, timeout=21)
            except requests.exceptions.RequestException as e:
                logger.warning("origin_download_failed", extra={"url": download_url, "error": str(e)})
                return result
            if r.status_code != 200:
                return result
            with open(full_path, "wb") as f:
                for chunk in r.iter_content(chunk_size=128):
                    f.write(chunk)
            try:
                with Image.open(full_path) as _check:
                    _check.verify()
            except Exception:
                os.remove(full_path)
                return result
            if _s3_bucket:
                _s3_upload(_s3_client(), _s3_key("full", domain, basename), full_path)

    if not os.path.exists(full_path):
        return result

    try:
        full_im = Image.open(full_path)
    except Exception:
        logger.warning("Corrupt cached image, removing: %s", full_path)
        os.remove(full_path)
        return result

    with full_im as im:
        result["status"] = "ok"
        result["full"] = {"path": full_path, "width": im.width, "height": im.height}

        # ── Scaled variants ──────────────────────────────────────────────────────
        # CACHE_SIZES are the tiers this deployment always maintains. Tiers the
        # caller requested explicitly via `tiers` are added even when absent
        # from CACHE_SIZES: the lean path already tried them first and only
        # reaches this loop when they could not be served, so generating them
        # here is the promised fallback (and is what makes the response geometry
        # match the tier the embedding actually analysed).
        variant_tiers = []
        for size_str in list(CACHE_SIZES) + list(tiers or []):
            if size_str == "full" or size_str in variant_tiers:
                continue
            variant_tiers.append(size_str)

        for size_str in variant_tiers:
            tier_result = _ensure_scaled_tier(im, size_str, domain, basename, cache_days)
            if tier_result is not None:
                result[size_str] = tier_result

    return result
