# syntax=docker/dockerfile:1.7
FROM python:3.11-slim AS base

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/app/.cache/huggingface \
    HF_HUB_DISABLE_TELEMETRY=1 \
    TOKENIZERS_PARALLELISM=false \
    OMP_NUM_THREADS=2 \
    WORKERS=2

# libgomp1 is required by onnxruntime; curl for healthcheck
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgomp1 \
        curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 1001 -s /bin/false appuser

WORKDIR /app

COPY services/embed_svc/requirements.txt ./
RUN pip install -r requirements.txt

# Pre-download the model with ONNX weights baked into the image so the first
# request after container start is fast (no network fetch, just memory load).
RUN python -c "from sentence_transformers import SentenceTransformer; \
m = SentenceTransformer('sentence-transformers/all-MiniLM-L6-v2', backend='onnx'); \
print('baked dim=', m.get_sentence_embedding_dimension())"

COPY services/embed_svc/app.py ./

RUN chown -R appuser:appuser /app
USER appuser

EXPOSE 8001

HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
    CMD curl -fsS http://localhost:8001/health || exit 1

# uvicorn --workers spawns N processes; each loads the model once at startup.
# For a 90MB model on a multi-core box, 2 workers is the sweet spot.
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port 8001 --workers ${WORKERS} --access-log --no-server-header"]
