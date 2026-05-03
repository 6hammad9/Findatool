const { createProducer } = require('../../../../shared/kafka/producer')
const config = require('../config')

const producer = createProducer(config.kafka.brokers)

async function publishQueryEvent(query, userId, requestId) {
  await producer.publish(config.kafka.queryTopic, query, {
    type: 'query',
    query,
    userId,
    requestId,
    ts: new Date().toISOString(),
  })
}

async function publishClickEvent(userId, query, docId, position, dwellMs) {
  await producer.publish(config.kafka.clickTopic, docId, {
    type: 'click',
    userId,
    query,
    docId,
    position,
    dwellMs,
    ts: new Date().toISOString(),
  })
}

module.exports = {
  connect: producer.connect,
  disconnect: producer.disconnect,
  publishQueryEvent,
  publishClickEvent,
}
