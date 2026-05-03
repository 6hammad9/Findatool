/**
 * Reads data/tools.raw.json, embeds each tool via embed-svc batch endpoint,
 * and indexes them in Redis Stack as a separate vector index `idx:tools`.
 *
 * Re-runnable: drops the index + all `tool:*` keys before reseeding.
 *
 * Env knobs:
 *   REDIS_URL         (default redis://localhost:6379)
 *   EMBED_SVC_URL     (default http://localhost:8001)
 *   INPUT_PATH        (default data/tools.raw.json)
 *   BATCH_SIZE        (default 32) — how many texts per embed-svc call
 */
const fs = require('fs/promises')
const path = require('path')
const axios = require('axios')
const { createClient, SCHEMA_FIELD_TYPE, SCHEMA_VECTOR_FIELD_ALGORITHM } = require('redis')

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379'
const EMBED_SVC_URL = process.env.EMBED_SVC_URL || 'http://localhost:8001'
const RAW_PATH = path.resolve(__dirname, '..', process.env.RAW_PATH || 'data/tools.raw.json')
const CLASSICS_PATH = path.resolve(__dirname, '..', process.env.CLASSICS_PATH || 'data/tools.classics.json')
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '32', 10)

const INDEX_NAME = 'idx:tools'
const KEY_PREFIX = 'tool:'
const VECTOR_DIM = 384

function buildText(tool) {
  // What we feed the embedder. Name + tagline are high-signal; description adds nuance;
  // topic names give categorical context that helps semantic clustering.
  const topicNames = (tool.topics || []).map((t) => t.name).join(', ')
  return [tool.name, tool.tagline, tool.description, topicNames]
    .filter(Boolean)
    .join('. ')
    .slice(0, 4000) // hard cap so we never exceed embed-svc's max length
}

async function embedBatch(texts) {
  const { data } = await axios.post(
    `${EMBED_SVC_URL}/api/v1/embed/batch`,
    { texts },
    { timeout: 60_000 }
  )
  return data.embeddings
}

async function loadJsonIfExists(p) {
  try {
    const raw = await fs.readFile(p, 'utf8')
    return JSON.parse(raw)
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

async function main() {
  // Classics first so they win on slug collisions with PH data
  const classics = await loadJsonIfExists(CLASSICS_PATH)
  const raw = await loadJsonIfExists(RAW_PATH)
  console.log(`Loaded ${classics.length} classics + ${raw.length} raw = ${classics.length + raw.length} total`)

  const seen = new Set()
  const tools = []
  for (const t of [...classics, ...raw]) {
    if (!t || !t.slug || seen.has(t.slug)) continue
    seen.add(t.slug)
    tools.push(t)
  }
  console.log(`After dedupe by slug: ${tools.length} tools`)

  const redis = createClient({ url: REDIS_URL })
  redis.on('error', (err) => console.error('Redis error:', err.message))
  await redis.connect()
  console.log(`Connected to Redis at ${REDIS_URL}`)

  // ── 1. Drop existing index + tool:* keys ─────────────────────────────────
  try {
    await redis.ft.dropIndex(INDEX_NAME)
    console.log(`Dropped existing index ${INDEX_NAME}`)
  } catch {
    /* index didn't exist — ok */
  }
  let deleted = 0
  for await (const keys of redis.scanIterator({ MATCH: `${KEY_PREFIX}*`, COUNT: 200 })) {
    if (keys.length > 0) {
      await redis.del(keys)
      deleted += keys.length
    }
  }
  if (deleted) console.log(`Deleted ${deleted} stale ${KEY_PREFIX}* keys`)

  // ── 2. Create the vector index ───────────────────────────────────────────
  await redis.ft.create(
    INDEX_NAME,
    {
      slug:       { type: SCHEMA_FIELD_TYPE.TAG, AS: 'slug' },
      name:       { type: SCHEMA_FIELD_TYPE.TEXT, WEIGHT: 3 },
      tagline:    { type: SCHEMA_FIELD_TYPE.TEXT, WEIGHT: 2 },
      description:{ type: SCHEMA_FIELD_TYPE.TEXT },
      topicSlugs: { type: SCHEMA_FIELD_TYPE.TAG, SEPARATOR: ',' },
      votes:      { type: SCHEMA_FIELD_TYPE.NUMERIC, SORTABLE: true },
      embedding: {
        type: SCHEMA_FIELD_TYPE.VECTOR,
        ALGORITHM: SCHEMA_VECTOR_FIELD_ALGORITHM.HNSW,
        TYPE: 'FLOAT32',
        DIM: VECTOR_DIM,
        DISTANCE_METRIC: 'COSINE',
        M: 16,
        EF_CONSTRUCTION: 200,
      },
    },
    { ON: 'HASH', PREFIX: KEY_PREFIX }
  )
  console.log(`Created index ${INDEX_NAME} (HNSW, COSINE, dim=${VECTOR_DIM})`)

  // ── 3. Batch-embed and HSET ─────────────────────────────────────────────
  let inserted = 0
  for (let i = 0; i < tools.length; i += BATCH_SIZE) {
    const batch = tools.slice(i, i + BATCH_SIZE)
    const texts = batch.map(buildText)
    const vectors = await embedBatch(texts)

    const pipe = redis.multi()
    batch.forEach((tool, j) => {
      const buffer = Buffer.from(new Float32Array(vectors[j]).buffer)
      pipe.hSet(`${KEY_PREFIX}${tool.slug}`, {
        slug: tool.slug,
        name: tool.name,
        tagline: tool.tagline || '',
        description: tool.description || '',
        website: tool.website || '',
        thumbnail: tool.thumbnail || '',
        votes: String(tool.votes || 0),
        topicSlugs: (tool.topics || []).map((t) => t.slug).join(','),
        topicNames: (tool.topics || []).map((t) => t.name).join(','),
        embedding: buffer,
      })
    })
    await pipe.exec()

    inserted += batch.length
    console.log(`  embedded ${inserted}/${tools.length}`)
  }

  console.log(`\nDone. Indexed ${inserted} tools into ${INDEX_NAME}.`)
  await redis.quit()
}

main().catch((err) => {
  console.error('Seed failed:', err.message)
  process.exit(1)
})
