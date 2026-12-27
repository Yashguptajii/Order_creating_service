const Redis = require('ioredis');
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redis = new Redis(redisUrl)
const redisSub = new Redis(redisUrl)

const bullConnection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
})
for (const [name, client] of [['redis', redis], ['redisSub', redisSub], ['bullConnection', bullConnection],]) {
    client.on('error', (err) => {
        console.error(`[Redis:${name}] error:`, err.message)
    })
}
module.exports = { redis, redisSub, bullConnection }