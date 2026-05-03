const express = require('express')
const router = express.Router()
const axios = require('axios')
const config = require('../config')
const redis = require('../services/redis')

const TOOLS_INDEX = 'idx:tools'
const TOOL_KEY_PREFIX = 'tool:'
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/

const RETURN_FIELDS = [
  'slug', 'name', 'tagline', 'description',
  'website', 'thumbnail', 'votes', 'topicNames', 'score',
]

// ── Helpers ─────────────────────────────────────────────────────────────────
async function embedQuery(text) {
  const { data } = await axios.post(
    `${config.services.embedSvcUrl}/api/v1/embed`,
    { text },
    { timeout: 5000 }
  )
  return data.embedding
}

async function knnTools(embedding, k) {
  const buffer = Buffer.from(new Float32Array(embedding).buffer)
  const result = await redis.getClient().ft.search(
    TOOLS_INDEX,
    '*=>[KNN $K @embedding $BLOB AS score]',
    {
      PARAMS: { K: k, BLOB: buffer },
      SORTBY: 'score',
      DIALECT: 2,
      RETURN: RETURN_FIELDS,
      LIMIT: { from: 0, size: k },
    }
  )
  return result.documents.map((d, i) => ({
    slug: d.value.slug,
    name: d.value.name,
    tagline: d.value.tagline,
    description: d.value.description,
    website: d.value.website,
    thumbnail: d.value.thumbnail || null,
    votes: parseInt(d.value.votes || '0', 10),
    topics: (d.value.topicNames || '').split(',').filter(Boolean),
    score: Number((1 - parseFloat(d.value.score)).toFixed(4)),
    rank: i + 1,
  }))
}

function publicTool(hash) {
  return {
    slug: hash.slug,
    name: hash.name,
    tagline: hash.tagline,
    description: hash.description,
    website: hash.website || null,
    thumbnail: hash.thumbnail || null,
    votes: parseInt(hash.votes || '0', 10),
    topics: (hash.topicNames || '').split(',').filter(Boolean),
  }
}

// ── POST /api/v1/tools/search  — free-text semantic search ──────────────────
router.post('/tools/search', async (req, res) => {
  const { query, k = 10 } = req.body || {}
  if (!query || typeof query !== 'string' || query.length > 500) {
    return res.status(400).json({ error: 'query (1..500 chars) required' })
  }
  const limit = Math.min(Math.max(parseInt(k, 10) || 10, 1), 50)

  try {
    const embedding = await embedQuery(query)
    const results = await knnTools(embedding, limit)
    return res.json({ query, count: results.length, results })
  } catch (err) {
    console.error('tools/search failed:', err.message)
    return res.status(500).json({ error: 'tools search failed' })
  }
})

// ── GET /api/v1/tools/:slug  — single tool detail ───────────────────────────
router.get('/tools/:slug', async (req, res) => {
  const { slug } = req.params
  if (!SLUG_RE.test(slug)) {
    return res.status(400).json({ error: 'invalid slug' })
  }
  try {
    const hash = await redis.getClient().hGetAll(`${TOOL_KEY_PREFIX}${slug}`)
    if (!hash || !hash.slug) {
      return res.status(404).json({ error: 'tool not found' })
    }
    return res.json(publicTool(hash))
  } catch (err) {
    console.error('tools/:slug failed:', err.message)
    return res.status(500).json({ error: 'tool fetch failed' })
  }
})

// ── GET /api/v1/tools/:slug/similar  — alternatives to X (the SEO play) ─────
router.get('/tools/:slug/similar', async (req, res) => {
  const { slug } = req.params
  if (!SLUG_RE.test(slug)) {
    return res.status(400).json({ error: 'invalid slug' })
  }
  const k = Math.min(Math.max(parseInt(req.query.k, 10) || 10, 1), 50)

  try {
    const hash = await redis.getClient().hGetAll(`${TOOL_KEY_PREFIX}${slug}`)
    if (!hash || !hash.slug) {
      return res.status(404).json({ error: 'tool not found' })
    }

    // Re-embed the tool's own text. Same recipe as ingestion so the query
    // vector matches the indexed-vector distribution. ~10ms cost per call.
    const text = [hash.name, hash.tagline, hash.description, hash.topicNames]
      .filter(Boolean).join('. ').slice(0, 4000)
    const embedding = await embedQuery(text)

    // Fetch k+1 then drop the self-match (it ranks #1 with score=1.0)
    const candidates = await knnTools(embedding, k + 1)
    const similar = candidates
      .filter((t) => t.slug !== slug)
      .slice(0, k)
      .map((t, i) => ({ ...t, rank: i + 1 }))

    return res.json({
      tool: publicTool(hash),
      count: similar.length,
      similar,
    })
  } catch (err) {
    console.error('tools/:slug/similar failed:', err.message)
    return res.status(500).json({ error: 'similar fetch failed' })
  }
})

module.exports = router
