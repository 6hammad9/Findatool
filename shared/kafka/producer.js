const { Kafka } = require('kafkajs')

function createProducer(brokers) {
  const clientId = process.env.SERVICE_NAME
  if (!clientId) throw new Error('SERVICE_NAME env variable is required')

  const kafka = new Kafka({
    clientId,
    brokers,
    retry: {
      retries: 5,
      initialRetryTime: 1000,
      multiplier: 1.5,
    },
    logLevel: 1,
  })

  const producer = kafka.producer({
    allowAutoTopicCreation: false,   // topics must be explicitly created
  })

  let connected = false

  async function connect() {
    try {
      await producer.connect()
      connected = true
      console.log(`[${clientId}] Kafka producer connected`)
    } catch (err) {
      console.log(`[${clientId}] Kafka unavailable — events will be skipped`)
    }
  }

  async function disconnect() {
    if (connected) {
      await producer.disconnect()
      connected = false
    }
  }

  async function publish(topic, key, payload) {
    if (!connected) return
    try {
      await producer.send({
        topic,
        messages: [{ key: String(key), value: JSON.stringify(payload) }],
      })
    } catch (err) {
      console.error(`[${clientId}] Kafka publish failed [${topic}]:`, err.message)
    }
  }

  return { connect, disconnect, publish }
}

module.exports = { createProducer }