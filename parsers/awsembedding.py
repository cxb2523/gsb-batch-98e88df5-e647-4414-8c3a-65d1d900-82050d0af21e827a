"""Multimodal image embeddings via Bedrock.

Adding a model means adding one enum member, and — only if its provider is not
already covered — one request builder and one response reader registered in
WIRE_FORMATS. Nothing else in this module or in main.py needs to change.

The three provider wire formats differ enough that they cannot be collapsed:
Cohere takes a list of data URIs and returns embeddings keyed by output type,
Nova takes a task envelope and returns a list of embedding objects, Titan takes
a bare base64 string and returns a single flat list.
"""

import base64
import io
import json
import os
import struct
import threading
import time
from enum import Enum

import boto3
import botocore.exceptions
from botocore.config import Config
from PIL import Image


# ── Wire formats ────────────────────────────────────────────────────────────
#
# A wire format is a pair of pure functions: one builds the InvokeModel body for
# a model and a base64 image, the other pulls the vector back out of the parsed
# response. Keeping them free of enum references means a new provider can be
# added without touching the enum machinery.

def _cohere_request(model, encoded_image):
	# input_type must be "image" here and "search_query" when embedding a text
	# query to search these vectors. The two are asymmetric, and mixing them up
	# degrades ranking silently rather than raising an error.
	return {
		"images": [f"data:image/jpeg;base64,{encoded_image}"],
		"input_type": "image",
		"embedding_types": ["float"],
		"output_dimension": model.dimensions
	}


def _cohere_vector(payload):
	return payload["embeddings"]["float"][0]


def _nova_request(model, encoded_image):
	return {
		"taskType": "SINGLE_EMBEDDING",
		"singleEmbeddingParams": {
			"embeddingPurpose": "GENERIC_INDEX",
			"embeddingDimension": model.dimensions,
			"image": {"format": "jpeg", "source": {"bytes": encoded_image}}
		}
	}


def _nova_vector(payload):
	return payload["embeddings"][0]["embedding"]


def _titan_request(model, encoded_image):
	return {
		"inputImage": encoded_image,
		"embeddingConfig": {"outputEmbeddingLength": model.dimensions}
	}


def _titan_vector(payload):
	return payload["embedding"]


WIRE_FORMATS = {
	"cohere": (_cohere_request, _cohere_vector),
	"nova": (_nova_request, _nova_vector),
	"titan": (_titan_request, _titan_vector),
}


class EmbeddingModel(Enum):
	"""Image embedding models, as (name, model_id, provider, wire_format,
	dimensions, supported_dimensions, eol_date, image_size_limit,
	tokens_per_image).

	model_id should be an inference profile where one exists. The bare
	`cohere.embed-v4:0` throttles at around 8 concurrent requests; the `global.`
	profile carries twice the regional token quota and did not throttle under the
	same load.

	dimensions must be one of supported_dimensions. These models are Matryoshka,
	so a shorter vector is a prefix of a longer one — but ask the API for the
	width you want rather than truncating, so the stored vector is unambiguous.

	tokens_per_image is what one image is expected to bill, and is what the pacer
	reserves. Set it to None for a model that is not token-metered, which skips
	pacing entirely.
	"""

	COHERE_EMBED_V4 = (
		"cohere-embed-v4",
		"global.cohere.embed-v4:0",
		"Cohere",
		"cohere",
		1024,
		(256, 512, 1024, 1536),
		None,
		5000000,
		6500       # 1110px renditions billed 4,085-6,280; reserve above the top
	)

	NOVA_2_MULTIMODAL = (
		"nova-2-multimodal",
		"amazon.nova-2-multimodal-embeddings-v1:0",
		"Amazon",
		"nova",
		1024,
		(256, 384, 1024, 3072),
		None,
		5000000,
		None       # reports 0 input tokens for images; not token-metered
	)

	def __init__(self, name: str, model_id: str, provider: str, wire_format: str,
				 dimensions: int, supported_dimensions: tuple, eol_date: str,
				 image_size_limit: int, tokens_per_image: int):
		if wire_format not in WIRE_FORMATS:
			raise ValueError(f"{name}: unknown wire format '{wire_format}'")
		if dimensions not in supported_dimensions:
			raise ValueError(
				f"{name}: dimensions {dimensions} not in supported {supported_dimensions}")
		self._name = name
		self._model_id = model_id
		self._provider = provider
		self._wire_format = wire_format
		self._dimensions = dimensions
		self._supported_dimensions = supported_dimensions
		self._eol_date = eol_date
		self._image_size_limit = image_size_limit
		self._tokens_per_image = tokens_per_image

	def list_models():
		return [
			{
				"name": model.name,
				"model_id": model.model_id,
				"eol_date": model.eol_date,
				"image_size_limit": model.image_size_limit,
				"provider": model.provider
			}
			for model in EmbeddingModel
		]

	@property
	def name(self):
		return self._name

	@property
	def model_id(self):
		return self._model_id

	@property
	def provider(self):
		return self._provider

	@property
	def dimensions(self):
		return self._dimensions

	@property
	def supported_dimensions(self):
		return self._supported_dimensions

	@property
	def eol_date(self):
		return self._eol_date

	@property
	def image_size_limit(self):
		return self._image_size_limit

	@property
	def tokens_per_image(self):
		return self._tokens_per_image

	def build_request(self, encoded_image):
		return WIRE_FORMATS[self._wire_format][0](self, encoded_image)

	def read_vector(self, payload):
		return WIRE_FORMATS[self._wire_format][1](payload)


# ── Pacing ──────────────────────────────────────────────────────────────────

class TokenBucket(object):
	"""Paces requests against a tokens-per-minute quota.

	Cohere's embedding quota is metered in input tokens, not requests, so
	batching several images into one call bills exactly the same as sending them
	one at a time. Concurrency does not help either: past the quota every extra
	request is rejected, and retrying into it converts throttling into backoff.
	The only thing that works is sending slower than the quota.

	Callers reserve an estimate before the call and settle up afterwards once the
	response reports what was actually billed, so a wrong estimate corrects
	itself within a minute rather than compounding.
	"""

	def __init__(self, tokens_per_minute):
		self.capacity = float(tokens_per_minute)
		self.available = float(tokens_per_minute)
		self.updated_at = time.monotonic()
		self.lock = threading.Lock()

	def _refill(self):
		"""Add the tokens earned since the last check. Caller must hold the lock."""
		now = time.monotonic()
		self.available = min(self.capacity, self.available + (now - self.updated_at) * self.capacity / 60.0)
		self.updated_at = now

	def reserve(self, cost):
		"""Block until `cost` tokens are available, then take them."""
		while True:
			with self.lock:
				self._refill()
				if self.available >= cost:
					self.available -= cost
					return
				shortfall_seconds = (cost - self.available) * 60.0 / self.capacity
			# Sleep outside the lock so other threads can still settle up.
			time.sleep(min(shortfall_seconds, 5.0))

	def settle(self, reserved, actual):
		"""Correct the bucket once the real token count is known."""
		if actual is None or actual == reserved:
			return
		with self.lock:
			self._refill()
			self.available = max(0.0, min(self.capacity, self.available + (reserved - actual)))


_client = None
_pacers = {}
_pacers_lock = threading.Lock()


def _get_pacer(model: EmbeddingModel):
	"""Return this model's pacer, or None if the model is not token-metered.

	Quotas are per-model, so each gets its own bucket. The budget comes from
	EMBEDDING_TOKENS_PER_MINUTE_<NAME> if set, else EMBEDDING_TOKENS_PER_MINUTE,
	else a default that leaves 10% headroom under Cohere's global 300K/min.
	"""
	if model.tokens_per_image is None:
		return None

	if model.model_id not in _pacers:
		with _pacers_lock:
			if model.model_id not in _pacers:
				env_suffix = model.name.upper().replace("-", "_")
				budget = os.getenv(f"EMBEDDING_TOKENS_PER_MINUTE_{env_suffix}") \
					or os.getenv("EMBEDDING_TOKENS_PER_MINUTE") \
					or "270000"
				_pacers[model.model_id] = TokenBucket(int(budget))
	return _pacers[model.model_id]


class AWSEmbedding(object):

	def __init__(self):
		self.aws_key = os.getenv("AWS_ACCESS_KEY")
		self.aws_secret = os.getenv("AWS_SECRET_ACCESS_KEY")
		self.aws_region = os.getenv("AWS_REGION")

	def get_client(self, connect_timeout=10, read_timeout=120):
		global _client
		if _client is None:
			_client = boto3.client('bedrock-runtime',
								region_name=self.aws_region,
								aws_access_key_id=self.aws_key,
								aws_secret_access_key=self.aws_secret,
								config=Config(connect_timeout=connect_timeout, read_timeout=read_timeout))
		return _client

	def _read_image_bytes(self, photo_file, model: EmbeddingModel):
		"""Read the image, shrinking it only if it exceeds the model's size limit.

		The embedding service reads the 1110px cache tier, which averages ~136 KB,
		so this normally returns the raw bytes untouched. The resampling path
		exists for the rare oversized rendition and mirrors awsanthropic.py.

		Raises:
			ValueError: If unable to resample the image below the model's limit.
		"""
		limit = model.image_size_limit

		with open(photo_file, 'rb') as image:
			raw_bytes = image.read()

		if limit is None or len(raw_bytes) < limit:
			return raw_bytes

		img = Image.open(io.BytesIO(raw_bytes))
		quality = 95

		try:
			while True:
				buf = io.BytesIO()
				img.save(buf, format="JPEG", quality=quality, optimize=True)
				data = buf.getvalue()

				if len(data) < limit:
					return data

				if quality > 20:
					quality -= 5
					continue

				width, height = img.size
				new_width = int(width * 0.9)
				new_height = int(height * 0.9)

				if new_width < 10 or new_height < 10:
					raise ValueError(
						f"Unable to resample image '{photo_file}' below {limit} bytes. "
						f"Original size: {len(raw_bytes)} bytes."
					)

				new_img = img.resize((new_width, new_height), Image.LANCZOS)
				img.close()
				img = new_img
		finally:
			img.close()

	def _encode_vector(self, vector):
		"""Pack a list of floats as little-endian float32, base64 encoded.

		Base64 rather than a JSON array because a 1024-dim vector is 4 KB packed
		and about 14 KB as JSON text. The consumer decodes it with PHP's
		unpack("g*", ...), which is float32 little-endian, so the byte order is
		stated explicitly here rather than left to the platform.
		"""
		packed = struct.pack(f"<{len(vector)}f", *vector)
		return base64.b64encode(packed).decode("ascii")

	def _billed_tokens(self, awsresponse):
		"""Input tokens Bedrock reported for this call, or None if absent."""
		headers = awsresponse.get('ResponseMetadata', {}).get('HTTPHeaders', {})
		raw = headers.get('x-amzn-bedrock-input-token-count')
		try:
			return int(raw) if raw is not None else None
		except (TypeError, ValueError):
			return None

	def _error(self, model, status, description):
		return {
			"body": None,
			"model": model.model_id,
			"provider": model.provider,
			"dimensions": model.dimensions,
			"status": status,
			"description": description,
			"full": None,
			"pacing_wait": 0.0
		}

	def fetch(self, photo_file, model: EmbeddingModel = EmbeddingModel.COHERE_EMBED_V4,
			  prompt=None, connect_timeout=10, read_timeout=120):
		"""Return one image embedding as base64 float32.

		`prompt` is accepted and ignored so the signature matches the other
		parsers; an embedding has nothing to prompt.
		"""
		client = self.get_client(connect_timeout, read_timeout)

		try:
			image_bytes = self._read_image_bytes(photo_file, model)
		except (OSError, ValueError) as e:
			return self._error(model, 400, str(e))

		encoded_image = base64.b64encode(image_bytes).decode("ascii")
		request = model.build_request(encoded_image)

		# Time spent waiting on the quota is reported separately from the call
		# itself. Folded together they are misleading: a paced run can wait tens
		# of seconds for a model that answers in one, which reads as a slow model
		# rather than a tight quota.
		pacer = _get_pacer(model)
		reserved = model.tokens_per_image
		waited = 0.0
		if pacer:
			wait_started = time.monotonic()
			pacer.reserve(reserved)
			waited = time.monotonic() - wait_started
		billed = None

		try:
			awsresponse = client.invoke_model(modelId=model.model_id, body=json.dumps(request))
			billed = self._billed_tokens(awsresponse)
			payload = json.loads(awsresponse['body'].read())
			vector = model.read_vector(payload)

			if len(vector) != model.dimensions:
				result = self._error(model, 500,
					f"expected {model.dimensions} dimensions, got {len(vector)}")
			else:
				result = {
					"body": {
						"dtype": "float32",
						"encoding": "base64",
						"vector": self._encode_vector(vector)
					},
					"model": model.model_id,
					"provider": model.provider,
					"dimensions": model.dimensions,
					"input_tokens": billed,
					"status": 200,
					"full": None
				}

		except (client.exceptions.AccessDeniedException,
				client.exceptions.ResourceNotFoundException,
				client.exceptions.ThrottlingException,
				client.exceptions.ValidationException,
				client.exceptions.ServiceQuotaExceededException) as e:
			result = self._error(model, 400, str(e))

		except (client.exceptions.ModelErrorException,
				client.exceptions.ModelTimeoutException,
				client.exceptions.InternalServerException,
				client.exceptions.ModelNotReadyException,
				client.exceptions.ServiceUnavailableException) as e:
			result = self._error(model, 500, str(e))

		except botocore.exceptions.BotoCoreError as e:
			result = self._error(model, 500, str(e))

		except (KeyError, IndexError, TypeError, ValueError) as e:
			result = self._error(model, 500, f"unexpected response shape: {e}")

		finally:
			if pacer:
				pacer.settle(reserved, billed)

		result["pacing_wait"] = round(waited, 3)
		return result
