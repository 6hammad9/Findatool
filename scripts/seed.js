const { createClient, SCHEMA_FIELD_TYPE, SCHEMA_VECTOR_FIELD_ALGORITHM } = require('redis')
const axios = require('axios')

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379'
const EMBED_SVC_URL = process.env.EMBED_SVC_URL || 'http://localhost:8001'
const INDEX_NAME = 'idx:docs'
const KEY_PREFIX = 'doc:'
const VECTOR_DIM = 384

const docs = [
  // ── Programming languages ────────────────────────────────────────────────
  { docId: 'doc_1',  title: 'Getting started with Python',         snippet: 'A beginner-friendly introduction to Python syntax, variables, and control flow.' },
  { docId: 'doc_2',  title: 'Async programming in Node.js',        snippet: 'Learn promises, async/await, and the event loop for non-blocking JavaScript.' },
  { docId: 'doc_3',  title: 'Java memory management explained',    snippet: 'How the JVM handles heap allocation, garbage collection, and memory leaks.' },
  { docId: 'doc_4',  title: 'Rust ownership and borrowing',        snippet: 'Master Rust safety guarantees through its ownership system and borrow checker.' },
  { docId: 'doc_5',  title: 'Go concurrency with goroutines',      snippet: 'Write concurrent programs using goroutines and channels in the Go language.' },
  { docId: 'doc_6',  title: 'TypeScript generics tutorial',        snippet: 'Build reusable type-safe components with TypeScript generic types and constraints.' },
  { docId: 'doc_7',  title: 'C++ smart pointers and RAII',         snippet: 'Avoid manual memory management using unique_ptr, shared_ptr, and weak_ptr in modern C++.' },
  { docId: 'doc_8',  title: 'Ruby on Rails basics',                snippet: 'Build your first MVC web application with Ruby on Rails and Active Record.' },

  // ── Web / DevOps / infra ─────────────────────────────────────────────────
  { docId: 'doc_9',  title: 'Docker for developers',               snippet: 'Containerize applications with Dockerfiles and orchestrate them using docker-compose.' },
  { docId: 'doc_10', title: 'Kubernetes deployment guide',         snippet: 'Deploy and scale microservices on a Kubernetes cluster with Pods, Services, and Ingress.' },
  { docId: 'doc_11', title: 'CI/CD pipelines with GitHub Actions', snippet: 'Automate testing and deployment workflows using GitHub Actions and reusable workflows.' },
  { docId: 'doc_12', title: 'Building REST APIs with Express',     snippet: 'Design HTTP routes, middleware, and JSON responses using the Express framework for Node.' },
  { docId: 'doc_13', title: 'React hooks explained',               snippet: 'Manage component state and side effects with useState, useEffect, and custom React hooks.' },
  { docId: 'doc_14', title: 'Redis caching patterns',              snippet: 'Cache database queries, sessions, and rate limits with Redis to reduce backend load.' },
  { docId: 'doc_15', title: 'PostgreSQL indexing strategies',      snippet: 'Speed up SQL queries with B-tree, GIN, and partial indexes in PostgreSQL.' },
  { docId: 'doc_16', title: 'Nginx reverse proxy setup',           snippet: 'Configure Nginx as a reverse proxy and load balancer for your backend services.' },

  // ── Data / ML ────────────────────────────────────────────────────────────
  { docId: 'doc_17', title: 'Intro to neural networks',            snippet: 'Understand neurons, layers, and backpropagation in feedforward neural networks.' },
  { docId: 'doc_18', title: 'Pandas DataFrame operations',         snippet: 'Filter, group, and aggregate tabular data efficiently with the Pandas library in Python.' },
  { docId: 'doc_19', title: 'Vector databases for AI applications', snippet: 'Store and search high-dimensional embeddings using vector databases for semantic retrieval.' },
  { docId: 'doc_20', title: 'Building chatbots with LLMs',         snippet: 'Use large language models, prompt engineering, and retrieval to build conversational agents.' },
  { docId: 'doc_21', title: 'SQL window functions',                snippet: 'Compute running totals, ranks, and moving averages using SQL window functions.' },
  { docId: 'doc_22', title: 'Apache Kafka fundamentals',           snippet: 'Stream events at scale with Kafka topics, partitions, producers, and consumer groups.' },

  // ── Lifestyle / hobbies ─ semantically far from tech, useful for testing ─
  { docId: 'doc_23', title: 'Authentic Italian pasta recipes',     snippet: 'Cook classic dishes like carbonara, cacio e pepe, and amatriciana with simple ingredients.' },
  { docId: 'doc_24', title: 'Marathon training plan for beginners', snippet: 'Build endurance over 16 weeks with a mix of long runs, intervals, and rest days.' },
  { docId: 'doc_25', title: 'Guitar chord progressions',           snippet: 'Learn common chord patterns used in pop, rock, and blues to start playing songs quickly.' },
  { docId: 'doc_26', title: 'Photography composition rules',       snippet: 'Improve your photos using rule of thirds, leading lines, and natural framing.' },
  { docId: 'doc_27', title: 'Beginner guide to chess openings',    snippet: 'Learn the Italian Game, Sicilian Defense, and other classic openings to start games strong.' },
  { docId: 'doc_28', title: 'Baking chocolate chip cookies',       snippet: 'Tips and tricks for soft, chewy cookies including butter temperature and resting the dough.' },
  { docId: 'doc_29', title: 'Hiking gear essentials',              snippet: 'Pack the right boots, layers, and navigation tools for safe day hikes and overnight trips.' },
  { docId: 'doc_30', title: 'Learning Spanish vocabulary',         snippet: 'Build a foundation of common Spanish words with spaced repetition and themed flashcards.' },
]

async function main() {
  const redis = createClient({ url: REDIS_URL })
  redis.on('error', (err) => console.error('Redis error:', err.message))
  await redis.connect()
  console.log(`Connected to Redis at ${REDIS_URL}`)

  // ── 1. Drop existing index + docs (idempotent re-runs) ──────────────────
  try {
    await redis.ft.dropIndex(INDEX_NAME)
    console.log(`Dropped existing index ${INDEX_NAME}`)
  } catch {
    // index didn't exist — fine
  }
  for await (const keys of redis.scanIterator({ MATCH: `${KEY_PREFIX}*`, COUNT: 100 })) {
    if (keys.length > 0) await redis.del(keys)
  }

  // ── 2. Create the vector index ──────────────────────────────────────────
  // FLAT algorithm + COSINE distance — exact search, fine for small corpora.
  // For 100k+ docs switch to HNSW for sublinear search at the cost of approximation.
  await redis.ft.create(
    INDEX_NAME,
    {
      docId:   { type: SCHEMA_FIELD_TYPE.TAG },
      title:   { type: SCHEMA_FIELD_TYPE.TEXT, WEIGHT: 2 },
      snippet: { type: SCHEMA_FIELD_TYPE.TEXT },
      embedding: {
        type: SCHEMA_FIELD_TYPE.VECTOR,
        ALGORITHM: SCHEMA_VECTOR_FIELD_ALGORITHM.FLAT,
        TYPE: 'FLOAT32',
        DIM: VECTOR_DIM,
        DISTANCE_METRIC: 'COSINE',
      },
    },
    { ON: 'HASH', PREFIX: KEY_PREFIX }
  )
  console.log(`Created index ${INDEX_NAME}`)

  // ── 3. Embed and insert each doc ────────────────────────────────────────
  let i = 0
  for (const doc of docs) {
    const text = `${doc.title}. ${doc.snippet}`
    const { data } = await axios.post(`${EMBED_SVC_URL}/api/v1/embed`, { text })
    const buffer = Buffer.from(new Float32Array(data.embedding).buffer)
    await redis.hSet(`${KEY_PREFIX}${doc.docId}`, {
      docId: doc.docId,
      title: doc.title,
      snippet: doc.snippet,
      embedding: buffer,
    })
    i++
    if (i % 10 === 0 || i === docs.length) {
      console.log(`  embedded ${i}/${docs.length}`)
    }
  }

  console.log(`\nDone. Inserted ${docs.length} docs into ${INDEX_NAME}.`)
  await redis.quit()
}

main().catch((err) => {
  console.error('Seed failed:', err.message)
  process.exit(1)
})
