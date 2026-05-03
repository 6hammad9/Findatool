if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config()
}

module.exports = {
  port: process.env.PORT || 8000,

  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
    resultTTL: 300,        // cache search results for 5 minutes
    sessionTTL: 1800,      // user session lives for 30 minutes
  },

  kafka: {
    brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
    clickTopic: 'events.clicks',
    queryTopic: 'events.queries',
    
  },

  services: {
    embedSvcUrl: process.env.EMBED_SVC_URL || 'http://localhost:8001',
    rerankerSvcUrl: process.env.RERANKER_SVC_URL || 'http://localhost:8002',
  },

  features: {
    cacheEnabled: process.env.CACHE_ENABLED === 'true',
    rerankerEnabled: process.env.RERANKER_ENABLED === 'true',
  },
}