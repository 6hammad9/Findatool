const express = require('express')
const router = express.Router()
const redis = require('../services/redis')
const kafka = require('../services/kafka')
const axios = require('axios')
const config = require('../config')
const { v4: uuidv4 } = require('uuid')

// POST /api/v1/search
router.post('/search', async (req, res) => {
  const { query, userId, page = 1, pageSize = 10 } = req.body

  if (!query) {
    return res.status(400).json({ error: 'query is required' })
  }

  const requestId = uuidv4()

  try {
    // ── 1. Check cache first ───────────────────────────────────────────────
    const cached = await redis.getCachedResults(query, page, pageSize)
    if (cached) {
      return res.json({ ...cached, cacheHit: true })
    }

    // ── 2. Get user click history from Redis ───────────────────────────────
    let clickHistory = []
    if (userId) {
      clickHistory = await redis.getUserClickHistory(userId)
    }

    // ── 3. Publish query event to Kafka (fire and forget) ──────────────────
    kafka.publishQueryEvent(query, userId, requestId)

    // ── 4. Get embedding from embed-svc ────────────────────────────────────
   // ── 4. Get embedding from embed-svc (non-fatal if unavailable) ────────────
let embedding = null
try {
  const embedResponse = await axios.post(
    `${config.services.embedSvcUrl}/api/v1/embed`,
    { text: query },
    { timeout: 5000 }   // don't wait forever
  )
  embedding = embedResponse.data.embedding
} catch (err) {
  console.log('embed-svc unavailable — skipping vector search, using stubs')
}

    // ── 5. ANN search against Redis VSS using the embedding ───────────────
    let candidates = []
    if (embedding) {
      try {
        candidates = await redis.vectorSearch(embedding, 20)
      } catch (err) {
        console.error('Vector search failed:', err.message)
      }
    }

    // ── 6. Rerank via reranker-svc ─────────────────────────────────────────
    let results = candidates
    if (config.features.rerankerEnabled) {
      try {
        const rerankResponse = await axios.post(
          `${config.services.rerankerSvcUrl}/api/v1/rerank`,
          { query, candidates, userClickHistory: clickHistory }
        )
        results = rerankResponse.data.results
      } catch (err) {
        console.log('Reranker unavailable — using original order')
      }
    }

    // ── 7. Paginate ────────────────────────────────────────────────────────
    const offset = (page - 1) * pageSize
    const pageResults = results.slice(offset, offset + pageSize)

    const response = {
      query,
      results: pageResults,
      total: results.length,
      page,
      cacheHit: false,
      requestId,
    }

    // ── 8. Cache the response ──────────────────────────────────────────────
    await redis.setCachedResults(query, page, pageSize, response)

    return res.json(response)

  } catch (err) {
    console.error('Search failed:', err.message)
    return res.status(500).json({ error: 'Search failed' })
  }
})

// POST /api/v1/click
router.post('/click', async (req, res) => {
  const { userId, query, docId, position, dwellMs } = req.body

  if (!userId || !query || !docId || position == null) {
    return res.status(400).json({ error: 'userId, query, docId and position are required' })
  }

  try {
    // fire all three concurrently — no need to wait for one before the other
    await Promise.all([
      redis.recordClick(userId, docId),
      redis.incrementDocCTR(query, docId),
      kafka.publishClickEvent(userId, query, docId, position, dwellMs),
    ])

    return res.status(202).json({ accepted: true })

  } catch (err) {
    console.error('Click recording failed:', err.message)
    return res.status(500).json({ error: 'Click recording failed' })
  }
})

module.exports = router