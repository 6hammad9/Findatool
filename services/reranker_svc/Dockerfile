FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/app/.cache/huggingface \
    HF_HUB_DISABLE_TELEMETRY=1 \
    TOKENIZERS_PARALLELISM=false \
    OMP_NUM_THREADS=2 \
    WORKERS=2

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgomp1 \
        curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 1001 -s /bin/false appuser

WORKDIR /app

COPY services/reranker_svc/requirements.txt ./
RUN pip install -r requirements.txt

# Pre-bake the cross-encoder so the first request after start is fast
RUN python -c "from sentence_transformers import CrossEncoder; \
m = CrossEncoder('cross-encoder/ms-marco-MiniLM-L-6-v2'); \
print('baked cross-encoder')"

COPY services/reranker_svc/app.py ./

RUN chown -R appuser:appuser /app
USER appuser

EXPOSE 8002

HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
    CMD curl -fsS http://localhost:8002/health || exit 1

CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port 8002 --workers ${WORKERS} --access-log --no-server-header"]
