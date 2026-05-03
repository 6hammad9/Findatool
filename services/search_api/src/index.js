const express = require('express')
const path = require('path')
const config = require('./config')
const redis = require('./services/redis')
const kafka = require('./services/kafka')
const searchRouter = require('./routes/search')
const toolsRouter = require('./routes/tools')

const app = express()
app.use(express.json())

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'search-api' })
})

app.use('/api/v1', searchRouter)
app.use('/api/v1', toolsRouter)
app.use(express.static(path.join(__dirname, '../public')))

async function start() {
  await redis.connect()
  await kafka.connect()
  app.listen(config.port, () => {
    console.log(`search-api running on port ${config.port}`)
  })
}

start().catch((err) => {
  console.error('Failed to start:', err)
  process.exit(1)
})

module.exports = app