/**
 * Pulls top SaaS / dev tools from the ProductHunt GraphQL API (v2),
 * ordered by votes, and writes a normalized JSON dataset to data/tools.raw.json.
 *
 * Auth: requires PH_TOKEN env var (ProductHunt developer bearer token).
 * Rate limit: 6,250 complexity points per 15 min for developer tokens — script
 * watches `x-rate-limit-remaining` and sleeps when low.
 *
 * Env knobs:
 *   PH_TOKEN          (required)  developer token
 *   TARGET_COUNT      (default 500)   how many tools to collect
 *   MIN_VOTES         (default 50)    quality filter
 *   PAGE_SIZE         (default 50)    per-query page size (max 50 on PH)
 *   OUTPUT_PATH       (default data/tools.raw.json)
 */
const fs = require('fs/promises')
const path = require('path')
const axios = require('axios')

const PH_TOKEN = process.env.PH_TOKEN
if (!PH_TOKEN) {
  console.error('PH_TOKEN env var is required. Set it in .env at project root.')
  process.exit(1)
}

const TARGET_COUNT = parseInt(process.env.TARGET_COUNT || '500', 10)
const MIN_VOTES = parseInt(process.env.MIN_VOTES || '50', 10)
const PAGE_SIZE = Math.min(parseInt(process.env.PAGE_SIZE || '50', 10), 50)
const OUTPUT_PATH = path.resolve(__dirname, '..', process.env.OUTPUT_PATH || 'data/tools.raw.json')
const ENDPOINT = 'https://api.producthunt.com/v2/api/graphql'

const client = axios.create({
  baseURL: ENDPOINT,
  headers: {
    Authorization: `Bearer ${PH_TOKEN}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'finda-tools-scraper/1.0',
  },
  timeout: 30000,
  validateStatus: () => true, // we'll check status manually
})

const QUERY = `
  query Posts($cursor: String, $first: Int!) {
    posts(first: $first, after: $cursor, order: VOTES) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          name
          slug
          tagline
          description
          url
          website
          votesCount
          createdAt
          thumbnail { url }
          topics(first: 8) { edges { node { name slug } } }
        }
      }
    }
  }
`

async function gql(variables, attempt = 0) {
  const res = await client.post('', { query: QUERY, variables })
  const remaining = parseInt(res.headers['x-rate-limit-remaining'] || '0', 10)
  const reset = parseInt(res.headers['x-rate-limit-reset'] || '60', 10)

  if (res.status === 429) {
    console.log(`rate limited; sleeping ${reset}s`)
    await sleep(reset * 1000)
    return gql(variables, attempt + 1)
  }
  if (res.status >= 500 && attempt < 3) {
    const wait = 1000 * Math.pow(2, attempt)
    console.log(`server error ${res.status}; retrying in ${wait}ms`)
    await sleep(wait)
    return gql(variables, attempt + 1)
  }
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.data).slice(0, 200)}`)
  }
  if (res.data.errors) {
    throw new Error(`GraphQL error: ${JSON.stringify(res.data.errors).slice(0, 300)}`)
  }
  return { data: res.data.data, remaining, reset }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function normalize(node) {
  return {
    id: node.id,
    slug: node.slug,
    name: node.name,
    tagline: (node.tagline || '').trim(),
    description: (node.description || '').replace(/\s+/g, ' ').trim(),
    website: node.website || null,
    productHuntUrl: node.url || null,
    thumbnail: node.thumbnail?.url || null,
    votes: node.votesCount,
    createdAt: node.createdAt,
    topics: (node.topics?.edges || []).map((e) => ({
      name: e.node.name,
      slug: e.node.slug,
    })),
  }
}

async function main() {
  console.log(`Target: ${TARGET_COUNT} tools (min ${MIN_VOTES} votes)`)
  console.log(`Output: ${OUTPUT_PATH}\n`)

  const tools = []
  const seenSlugs = new Set()
  let cursor = null
  let page = 0
  let droppedLowVotes = 0
  let droppedNoWebsite = 0

  while (tools.length < TARGET_COUNT) {
    page++
    let result
    try {
      result = await gql({ cursor, first: PAGE_SIZE })
    } catch (err) {
      console.error(`page ${page} failed: ${err.message}`)
      break
    }

    const edges = result.data.posts.edges
    if (edges.length === 0) {
      console.log('no more pages from API')
      break
    }

    for (const { node } of edges) {
      const tool = normalize(node)
      if (tool.votes < MIN_VOTES) {
        droppedLowVotes++
        continue
      }
      if (!tool.website) {
        droppedNoWebsite++
        continue
      }
      if (seenSlugs.has(tool.slug)) continue
      seenSlugs.add(tool.slug)
      tools.push(tool)
      if (tools.length >= TARGET_COUNT) break
    }

    console.log(
      `[page ${page}] +${edges.length} fetched · ${tools.length}/${TARGET_COUNT} kept · rate-limit-remaining=${result.remaining}`
    )

    if (!result.data.posts.pageInfo.hasNextPage) {
      console.log('reached end of feed')
      break
    }
    cursor = result.data.posts.pageInfo.endCursor

    // ProductHunt complexity budget: throttle when getting close to the cap
    if (result.remaining < 1500) {
      console.log(`rate limit low (${result.remaining}); sleeping ${result.reset}s`)
      await sleep(result.reset * 1000)
    } else {
      await sleep(250) // light throttle to be polite
    }
  }

  // make sure data/ exists
  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true })
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(tools, null, 2))

  console.log(
    `\nDone. ${tools.length} tools written to ${OUTPUT_PATH}` +
      ` (dropped: ${droppedLowVotes} low-vote, ${droppedNoWebsite} no-website)`
  )
}

main().catch((err) => {
  console.error('Scrape failed:', err.message)
  process.exit(1)
})
