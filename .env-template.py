MICROSOFT_CS_KEY = ""
MICROSOFT_CS_ENDPOINT = ""
MICROSOFT_CS_API_VERSION = ""

IMAGGA_SECRET = ""
IMAGGA_KEY = ""

CLARIFAI_PAT = ""

GOOGLE_API_KEY = ""

AWS_ACCESS_KEY = ""
AWS_SECRET_ACCESS_KEY = ""
AWS_REGION = ""

AZURE_OPENAI_KEY = ""
AZURE_OPENAI_ENDPOINT = ""
AZURE_OPENAI_API_VERSION = ""

HYPERBOLIC_API_KEY = ""

IMAGE_CACHE_DAYS = 30
IMAGE_CACHE_SIZES = "full,1110,512"
IMAGE_CACHE_DIR = "cache/"
IMAGE_CACHE_S3_BUCKET = ""
IMAGE_CACHE_S3_PREFIX = ""

FLASK_APP = "main"

USER_AGENT = "data-grinder/1.0"

MAX_PROMPT_LEN = 500
LLM_CONNECT_TIMEOUT = 10
LLM_READ_TIMEOUT = 60
LLM_WORKERS = 10
REQUEST_BUDGET = 90

# Cache tier the embedding models read. A scaled rendition is a fraction of the
# size of the original and is still larger than any of these encoders' input
# size, so there is nothing to gain from embedding the full-resolution file.
# This tier is looked up locally and in S3 by path, so it need not appear in
# IMAGE_CACHE_SIZES to be used when it already exists. If it exists in neither
# place, an embedding-only request falls back to the normal path: it downloads
# the original once and generates THIS tier from it (cached locally and in
# S3), rather than silently embedding the original. The response's
# tier/width/height describe the analysed tier and scalefactor is full width
# divided by tier width. Measured on a 2550px rendition: 12,301 input tokens
# for the full image against 6,280 for the 1110 tier and 1,278 for 512, and
# since the quota is metered in tokens it costs throughput as well as money.
# Check the tier and input_tokens fields in a response after changing this.
EMBEDDING_IMAGE_TIER = "1110"

# Tokens per minute the embedding models may spend. Cohere's quota is metered in
# input tokens rather than requests, so batching and concurrency change nothing
# and the only way to avoid throttling is to send slower than the quota. The
# parser paces itself to this budget. Leave headroom under the real quota: 270000
# sits about 10% under the 300000/min of the global inference profile. Per-model
# overrides take the form EMBEDDING_TOKENS_PER_MINUTE_<NAME>, upper case with
# hyphens as underscores, e.g. EMBEDDING_TOKENS_PER_MINUTE_COHERE_EMBED_V4.
# Models that are not token-metered ignore this entirely.
EMBEDDING_TOKENS_PER_MINUTE = 270000

RUN_INTEGRATION = 0