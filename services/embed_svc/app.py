"""
embed-svc — local sentence embedding service.

Endpoints:
  GET  /health             liveness + readiness (model loaded)
  GET  /metrics            Prometheus exposition
  POST /api/v1/embed       single text -> 384-dim float vector
  POST /api/v1/embed/batch list of texts -> list of vectors

Backend: sentence-transformers with ONNX Runtime for ~3x CPU throughput.
"""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from typing import List

from fastapi import FastAPI, HTTPException, Response, status
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from pydantic import BaseModel, Field, field_validator
from sentence_transformers import SentenceTransformer

# ── Config ──────────────────────────────────────────────────────────────────
MODEL_NAME = os.environ.get("MODEL_NAME", "sentence-transformers/all-MiniLM-L6-v2")
MODEL_BACKEND = os.environ.get("MODEL_BACKEND", "onnx")  # "onnx" | "torch"
MAX_BATCH_SIZE = int(os.environ.get("MAX_BATCH_SIZE", "64"))
MAX_TEXT_LENGTH = int(os.environ.get("MAX_TEXT_LENGTH", "8192"))
LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO").upper()

# ── Logging (single-line JSON) ──────────────────────────────────────────────
logging.basicConfig(
    level=LOG_LEVEL,
    format='{"ts":"%(asctime)s","level":"%(levelname)s","logger":"%(name)s","msg":"%(message)s"}',
)
log = logging.getLogger("embed-svc")

# ── Metrics ─────────────────────────────────────────────────────────────────
REQUESTS = Counter(
    "embed_requests_total",
    "Total embed requests by endpoint and HTTP status",
    ["endpoint", "status"],
)
LATENCY = Histogram(
    "embed_latency_seconds",
    "Inference latency in seconds, by endpoint",
    ["endpoint"],
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0),
)
BATCH_OBSERVED = Histogram(
    "embed_batch_size",
    "Observed batch size per request",
    buckets=(1, 2, 4, 8, 16, 32, 64, 128),
)


# ── Service state ───────────────────────────────────────────────────────────
class State:
    model: SentenceTransformer | None = None
    dim: int = 0
    ready: bool = False


state = State()


# ── Lifespan: load + warmup the model exactly once per worker ───────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info(f"loading model name={MODEL_NAME} backend={MODEL_BACKEND}")
    kwargs = {}
    if MODEL_BACKEND == "onnx":
        kwargs["backend"] = "onnx"
    state.model = SentenceTransformer(MODEL_NAME, **kwargs)
    state.dim = state.model.get_sentence_embedding_dimension()
    # warmup forward pass so the first user request isn't a cold start
    state.model.encode(["warmup"], normalize_embeddings=True)
    state.ready = True
    log.info(f"model ready dim={state.dim}")
    yield
    state.ready = False
    log.info("shutting down")


app = FastAPI(title="embed-svc", version="1.0.0", lifespan=lifespan)


# ── Schemas ─────────────────────────────────────────────────────────────────
class EmbedRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=MAX_TEXT_LENGTH)


class EmbedResponse(BaseModel):
    embedding: List[float]
    dim: int
    model: str


class BatchEmbedRequest(BaseModel):
    texts: List[str] = Field(..., min_length=1, max_length=MAX_BATCH_SIZE)

    @field_validator("texts")
    @classmethod
    def _validate_each(cls, v: List[str]) -> List[str]:
        for i, t in enumerate(v):
            if not t or len(t) > MAX_TEXT_LENGTH:
                raise ValueError(f"texts[{i}] must be 1..{MAX_TEXT_LENGTH} chars")
        return v


class BatchEmbedResponse(BaseModel):
    embeddings: List[List[float]]
    dim: int
    model: str


# ── Endpoints ───────────────────────────────────────────────────────────────
@app.get("/health")
def health():
    if not state.ready:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="model loading")
    return {
        "status": "ok",
        "service": "embed-svc",
        "model": MODEL_NAME,
        "backend": MODEL_BACKEND,
        "dim": state.dim,
    }


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.post("/api/v1/embed", response_model=EmbedResponse)
def embed(req: EmbedRequest):
    if not state.ready:
        raise HTTPException(status_code=503, detail="model not ready")
    try:
        with LATENCY.labels(endpoint="single").time():
            vec = state.model.encode(
                req.text,
                normalize_embeddings=True,
                convert_to_numpy=True,
            )
        REQUESTS.labels(endpoint="single", status="200").inc()
        BATCH_OBSERVED.observe(1)
        return {"embedding": vec.tolist(), "dim": state.dim, "model": MODEL_NAME}
    except Exception as e:  # pragma: no cover
        REQUESTS.labels(endpoint="single", status="500").inc()
        log.exception(f"embed failed: {e}")
        raise HTTPException(status_code=500, detail="inference failed")


@app.post("/api/v1/embed/batch", response_model=BatchEmbedResponse)
def embed_batch(req: BatchEmbedRequest):
    if not state.ready:
        raise HTTPException(status_code=503, detail="model not ready")
    try:
        with LATENCY.labels(endpoint="batch").time():
            vecs = state.model.encode(
                req.texts,
                normalize_embeddings=True,
                convert_to_numpy=True,
                batch_size=MAX_BATCH_SIZE,
            )
        REQUESTS.labels(endpoint="batch", status="200").inc()
        BATCH_OBSERVED.observe(len(req.texts))
        return {"embeddings": vecs.tolist(), "dim": state.dim, "model": MODEL_NAME}
    except Exception as e:  # pragma: no cover
        REQUESTS.labels(endpoint="batch", status="500").inc()
        log.exception(f"batch embed failed: {e}")
        raise HTTPException(status_code=500, detail="inference failed")
