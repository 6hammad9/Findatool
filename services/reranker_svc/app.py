"""
reranker-svc — local cross-encoder reranker.

Takes a query + list of candidate texts, returns each candidate scored by
relevance. Used to refine the top-K results from vector search.

Backend: cross-encoder/ms-marco-MiniLM-L-6-v2 (22M params, fast on CPU,
the standard for second-stage reranking).
"""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from typing import List

from fastapi import FastAPI, HTTPException, Response, status
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from pydantic import BaseModel, Field, field_validator
from sentence_transformers import CrossEncoder

# ── Config ──────────────────────────────────────────────────────────────────
MODEL_NAME = os.environ.get("MODEL_NAME", "cross-encoder/ms-marco-MiniLM-L-6-v2")
MAX_CANDIDATES = int(os.environ.get("MAX_CANDIDATES", "100"))
MAX_TEXT_LENGTH = int(os.environ.get("MAX_TEXT_LENGTH", "2000"))
LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO").upper()

# ── Logging ─────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=LOG_LEVEL,
    format='{"ts":"%(asctime)s","level":"%(levelname)s","logger":"%(name)s","msg":"%(message)s"}',
)
log = logging.getLogger("reranker-svc")

# ── Metrics ─────────────────────────────────────────────────────────────────
REQUESTS = Counter("rerank_requests_total", "Rerank requests by HTTP status", ["status"])
LATENCY = Histogram(
    "rerank_latency_seconds",
    "Rerank latency in seconds",
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5),
)
CANDIDATE_COUNT = Histogram(
    "rerank_candidate_count",
    "Number of candidates per request",
    buckets=(1, 5, 10, 25, 50, 100),
)


# ── State ───────────────────────────────────────────────────────────────────
class State:
    model: CrossEncoder | None = None
    ready: bool = False


state = State()


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info(f"loading cross-encoder name={MODEL_NAME}")
    state.model = CrossEncoder(MODEL_NAME)
    # warmup so first user request isn't a cold start
    state.model.predict([("warmup query", "warmup passage")])
    state.ready = True
    log.info("model ready")
    yield
    state.ready = False
    log.info("shutting down")


app = FastAPI(title="reranker-svc", version="1.0.0", lifespan=lifespan)


# ── Schemas ─────────────────────────────────────────────────────────────────
class Candidate(BaseModel):
    id: str = Field(..., min_length=1, max_length=200)
    text: str = Field(..., min_length=1, max_length=MAX_TEXT_LENGTH)


class RerankRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=2000)
    candidates: List[Candidate] = Field(..., min_length=1, max_length=MAX_CANDIDATES)

    @field_validator("candidates")
    @classmethod
    def _unique_ids(cls, v: List[Candidate]) -> List[Candidate]:
        ids = [c.id for c in v]
        if len(ids) != len(set(ids)):
            raise ValueError("candidate ids must be unique")
        return v


class RerankResult(BaseModel):
    id: str
    score: float


class RerankResponse(BaseModel):
    results: List[RerankResult]
    model: str


# ── Endpoints ───────────────────────────────────────────────────────────────
@app.get("/health")
def health():
    if not state.ready:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="model loading")
    return {"status": "ok", "service": "reranker-svc", "model": MODEL_NAME}


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.post("/api/v1/rerank", response_model=RerankResponse)
def rerank(req: RerankRequest):
    if not state.ready:
        raise HTTPException(status_code=503, detail="model not ready")
    try:
        with LATENCY.time():
            pairs = [(req.query, c.text) for c in req.candidates]
            scores = state.model.predict(pairs, convert_to_numpy=True)
            ranked = sorted(
                ({"id": c.id, "score": float(s)} for c, s in zip(req.candidates, scores)),
                key=lambda x: x["score"],
                reverse=True,
            )
        REQUESTS.labels(status="200").inc()
        CANDIDATE_COUNT.observe(len(req.candidates))
        return {"results": ranked, "model": MODEL_NAME}
    except Exception as e:  # pragma: no cover
        REQUESTS.labels(status="500").inc()
        log.exception(f"rerank failed: {e}")
        raise HTTPException(status_code=500, detail="rerank failed")
