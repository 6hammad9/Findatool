const { createClient } = require('redis')
const config = require('../config')

let client = null

async function connect() {
  client = createClient({
    url: config.redis.url,
    socket: {
      reconnectStrategy: (retries) => {
        if (retries > 3) {
          console.log('Redis not available — will retry in 10s')
          return 10000   // wait 10s between retries, stop spamming
        }
        return 1000
      }
    }
  })

  client.on('error', (err) => {
    if (err.code === 'ECONNREFUSED') return  // suppress — already logged above
    console.error('Redis error:', err.message)
  })
  client.on('connect', () => console.log('Redis connected'))
  client.on('reconnecting', () => console.log('Redis reconnecting...'))

  await client.connect().catch(() => {
    console.log('Redis unavailable — app will start anyway and retry in background')
  })
}

async function disconnect() {
  if (client) await client.quit()
}

function getClient() {
  if (!client) throw new Error('Redis not connected — call connect() first')
  return client
}

// ── Cache helpers ─────────────────────────────────────────────────────────────

function _cacheKey(query, page, pageSize) {
  const normalized = query.toLowerCase().trim()
  return `cache:results:${normalized}:${page}:${pageSize}`
}

async function getCachedResults(query, page, pageSize) {
  if (!config.features.cacheEnabled) return null
  const raw = await getClient().get(_cacheKey(query, page, pageSize))
  if (raw) {
    console.log('cache hit:', query)
    return JSON.parse(raw)
  }
  return null
}

async function setCachedResults(query, page, pageSize, data) {
  if (!config.features.cacheEnabled) return
  await getClient().setEx(
    _cacheKey(query, page, pageSize),
    config.redis.resultTTL,
    JSON.stringify(data)
  )
}

// ── User session helpers ──────────────────────────────────────────────────────

async function getUserClickHistory(userId, limit = 5) {
  return await getClient().lRange(`session:${userId}:clicks`, 0, limit - 1)
}

async function recordClick(userId, docId) {
  const key = `session:${userId}:clicks`
  const r = getClient()
  await r.lPush(key, docId)
  await r.lTrim(key, 0, 49)       // keep last 50 clicks
  await r.expire(key, config.redis.sessionTTL)
}

async function incrementDocCTR(query, docId, weight = 1.0) {
  const normalized = query.toLowerCase().trim()
  const key = `clicks:q:${normalized}`
  await getClient().zIncrBy(key, weight, docId)
  await getClient().expire(key, 604800)   // 7 days
}

// ── Vector search (Redis Stack RediSearch + KNN) ──────────────────────────────
// Redis returns COSINE distance (0 = identical). We convert to similarity for
// callers: similarity = 1 - distance, so 1.0 = identical, ~0 = unrelated.

const INDEX_NAME = 'idx:docs'

// Fetch click counts for a list of slugs given a query string. Returns a Map
// of slug → click_count (0 if never clicked). Single round trip via ZMSCORE.
async function getClickScores(query, slugs) {
  if (!slugs || slugs.length === 0) return new Map()
  const normalized = query.toLowerCase().trim()
  const key = `clicks:q:${normalized}`
  let scores
  try {
    scores = await getClient().zmScore(key, slugs)
  } catch {
    // Fallback if zmScore not supported — sequential ZSCORE calls
    scores = await Promise.all(slugs.map((s) => getClient().zScore(key, s)))
  }
  return new Map(slugs.map((s, i) => {
    const v = scores?.[i]
    return [s, v === null || v === undefined ? 0 : Number(v)]
  }))
}

async function vectorSearch(embedding, k = 10) {
  const buffer = Buffer.from(new Float32Array(embedding).buffer)
  const result = await getClient().ft.search(
    INDEX_NAME,
    '*=>[KNN $K @embedding $BLOB AS score]',
    {
      PARAMS: { K: k, BLOB: buffer },
      SORTBY: 'score',
      DIALECT: 2,
      RETURN: ['docId', 'title', 'snippet', 'score'],
      LIMIT: { from: 0, size: k },
    }
  )

  return result.documents.map((d, i) => ({
    docId: d.value.docId,
    title: d.value.title,
    snippet: d.value.snippet,
    score: Number((1 - parseFloat(d.value.score)).toFixed(4)),
    rank: i + 1,
  }))
}

module.exports = {
  connect,
  disconnect,
  getClient,
  getCachedResults,
  setCachedResults,
  getUserClickHistory,
  recordClick,
  incrementDocCTR,
  vectorSearch,
  getClickScores,
}