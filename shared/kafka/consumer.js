const { Kafka } = require('kafkajs')

function createConsumer(brokers, groupId) {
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

  const consumer = kafka.consumer({
    groupId,
    allowAutoTopicCreation: false,
  })

  async function connect() {
    try {
      await consumer.connect()
      console.log(`[${clientId}] Kafka consumer connected`)
    } catch (err) {
      console.log(`[${clientId}] Kafka consumer unavailable`)
    }
  }

  async function disconnect() {
    await consumer.disconnect()
  }

  async function subscribe(topics) {
    for (const topic of topics) {
      await consumer.subscribe({ topic, fromBeginning: false })
    }
  }

  async function run(handler) {
    await consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        try {
          const payload = JSON.parse(message.value.toString())
          await handler(topic, payload)
        } catch (err) {
          console.error(`[${clientId}] Failed to process message:`, err.message)
        }
      },
    })
  }

  return { connect, disconnect, subscribe, run }
}

module.exports = { createConsumer }