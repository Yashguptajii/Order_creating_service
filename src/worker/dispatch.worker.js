const { Worker } = require('bullmq');
const { bullConnection } = require('../config/redis.js');
const { dispatchOrder, expireOffer } = require('../services/dispatch.service.js');

function startDispatchWorker() {
  const worker = new Worker(
    'dispatch',
    async (job) => {
      if (job.name === 'dispatch-order') {
        return dispatchOrder(job.data.orderId, job.data.attempt || 1);
      }
      if (job.name === 'offer-timeout') {
        return expireOffer(job.data.offerId, job.data.orderId, job.data.attempt || 1);
      }
    },
    {
      connection: bullConnection,
      concurrency: 10,
    }
  );

  worker.on('completed', (job, result) => {
    console.log(`[DispatchWorker] ${job.name} (${job.id}) ->`, result);
  });

  worker.on('failed', (job, err) => {
    console.error(`[DispatchWorker] ${job?.name} (${job?.id}) failed:`, err.message);
  });

  console.log('BullMQ Dispatch Worker started');
  return worker;
}

module.exports = { startDispatchWorker };