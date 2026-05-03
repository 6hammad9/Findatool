# Findatool

Semantic search across 500+ SaaS and developer tools — type what you need in plain English, get tools that match the *meaning*, not just the keywords.

Built on a local-first vector search engine. Zero data leaves your machine.

## What it does

- **Semantic search** — "AI tool to summarize meetings" finds Fathom, CoAgentor, etc.
- **Find alternatives** — `/tools/notion/similar` returns Confluence, Asana, Monday, GitBook
- **Click tracking** — every interaction recorded in Redis for future ranking signals

## Architecture

| Service | Stack | Purpose |
|---|---|---|
| `search-api` | Node.js · Express 5 · Redis 5 | Orchestrates retrieval, caching, click tracking, frontend |
| `embed-svc` | Python 3.11 · FastAPI · sentence-transformers + ONNX | Local 384-dim text embeddings |
| `redis` | Redis Stack | Vector index (HNSW · COSINE), cache, session store |

All inference runs locally. No OpenAI, no Pinecone, no third-party APIs.

## Quickstart

```bash
docker compose up --build -d
npm install
echo "PH_TOKEN=your_producthunt_developer_token" > .env
npm run scrape:tools    # pulls 500 tools from ProductHunt
npm run seed:tools      # embeds + indexes them in Redis
```

Open <http://localhost:8000>.

## API

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/v1/tools/search` | POST | Free-text semantic search |
| `/api/v1/tools/:slug` | GET | Single tool detail |
| `/api/v1/tools/:slug/similar` | GET | "Alternatives to X" |
| `/health` | GET | Liveness check |

## Repository layout

```
services/
  search_api/      Node.js search backend + frontend
  embed_svc/       Python embedding microservice
shared/
  kafka/           Event publishing scaffold
scripts/
  scrape_tools.js  ProductHunt GraphQL scraper
  seed_tools.js    Embed + index pipeline
  seed.js          Reference index for the demo docs
data/
  tools.classics.json  Hand-curated 60 well-known tools
  tools.raw.json       Output of the scrape (gitignored if you prefer)
```

## License

MIT.
