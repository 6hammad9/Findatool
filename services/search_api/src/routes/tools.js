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

async function rerankCandidates(query, candidates) {
  // Cross-encoder takes the full (name + tagline + description) as the passage
  const payload = {
    query,
    candidates: candidates.map((c) => ({
      id: c.slug,
      text: [c.name, c.tagline, c.description].filter(Boolean).join('. ').slice(0, 1500),
    })),
  }
  const { data } = await axios.post(
    `${config.services.rerankerSvcUrl}/api/v1/rerank`,
    payload,
    { timeout: 10_000 }
  )
  return new Map(data.results.map((r) => [r.id, r.score]))
}

function applyRerank(candidates, scoreMap) {
  return candidates
    .map((c) => ({ ...c, rerankerScore: scoreMap.get(c.slug) ?? -Infinity }))
    .sort((a, b) => b.rerankerScore - a.rerankerScore)
}

// Tier-based ranking:
//   tier 1 — anything clicked at least once, ordered by click count desc, then base score
//   tier 2 — never-clicked tools, ordered by base score
// Demo-friendly: any click → tool jumps above all unclicked tools.
// For production, you'd switch back to a continuous boost (`base + α·log(1+clicks)`).
function applyClickBoost(candidates, clickScores, useReranker) {
  const scored = candidates.map((c) => {
    const base = useReranker ? (c.rerankerScore ?? 0) : (c.score ?? 0)
    const clicks = clickScores.get(c.slug) || 0
    return { ...c, clickCount: clicks, finalScore: Number(base.toFixed(4)) }
  })
  return scored.sort((a, b) => {
    // clicked tools always above unclicked
    const aClicked = a.clickCount > 0 ? 1 : 0
    const bClicked = b.clickCount > 0 ? 1 : 0
    if (aClicked !== bClicked) return bClicked - aClicked
    // within tier, more clicks first; tie-break by base score
    if (a.clickCount !== b.clickCount) return b.clickCount - a.clickCount
    return b.finalScore - a.finalScore
  })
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
    // Pull a wider net (3x) when reranking — vector search is recall, reranker is precision
    const fetchN = config.features.rerankerEnabled ? Math.min(Math.max(limit * 3, 30), 50) : limit
    let candidates = await knnTools(embedding, fetchN)
    let reranked = false

    if (config.features.rerankerEnabled && candidates.length > 0) {
      try {
        const scoreMap = await rerankCandidates(query, candidates)
        candidates = applyRerank(candidates, scoreMap)
        reranked = true
      } catch (err) {
        console.warn('rerank failed, using vector order:', err.message)
      }
    }

    // Click-feedback boost: tools clicked for this query float up
    const clickScores = await redis.getClickScores(query, candidates.map((c) => c.slug))
    candidates = applyClickBoost(candidates, clickScores, reranked)

    const results = candidates.slice(0, limit).map((c, i) => ({ ...c, rank: i + 1 }))
    return res.json({ query, count: results.length, reranked, results })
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
  const fromQuery = (req.query.from || '').toString().trim().slice(0, 500)

  try {
    const hash = await redis.getClient().hGetAll(`${TOOL_KEY_PREFIX}${slug}`)
    if (!hash || !hash.slug) {
      return res.status(404).json({ error: 'tool not found' })
    }

    // Implicit click capture — if the caller passed ?from=<original query>,
    // navigating to "alternatives to X" counts as a click on X for that query.
    // Bulletproof against frontend cache: navigation = click record.
    if (fromQuery) {
      redis.incrementDocCTR(fromQuery, slug).catch((e) =>
        console.warn('implicit click record failed:', e.message)
      )
    }

    // Re-embed the tool's own text. Same recipe as ingestion so the query
    // vector matches the indexed-vector distribution. ~10ms cost per call.
    const text = [hash.name, hash.tagline, hash.description, hash.topicNames]
      .filter(Boolean).join('. ').slice(0, 4000)
    const embedding = await embedQuery(text)

    // Fetch a wider candidate pool when reranking; drop the self-match
    const fetchN = config.features.rerankerEnabled ? Math.min(Math.max(k * 3, 30), 50) : k + 1
    let candidates = (await knnTools(embedding, fetchN)).filter((t) => t.slug !== slug)
    let reranked = false

    if (config.features.rerankerEnabled && candidates.length > 0) {
      try {
        const queryText = [hash.name, hash.tagline].filter(Boolean).join(' — ')
        const scoreMap = await rerankCandidates(queryText, candidates)
        candidates = applyRerank(candidates, scoreMap)
        reranked = true
      } catch (err) {
        console.warn('rerank failed, using vector order:', err.message)
      }
    }

    // Click-feedback boost: alternatives users clicked from this slug's page float up
    const clickKey = `similar:${slug}`
    const clickScores = await redis.getClickScores(clickKey, candidates.map((c) => c.slug))
    candidates = applyClickBoost(candidates, clickScores, reranked)

    const similar = candidates.slice(0, k).map((t, i) => ({ ...t, rank: i + 1 }))

    return res.json({
      tool: publicTool(hash),
      count: similar.length,
      reranked,
      similar,
    })
  } catch (err) {
    console.error('tools/:slug/similar failed:', err.message)
    return res.status(500).json({ error: 'similar fetch failed' })
  }
})

module.exports = router
