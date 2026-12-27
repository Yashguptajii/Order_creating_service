const { Worker } = require('bullmq');
const { bullConnection } = require('../config/redis.js');
const { dispatchOrder, expireOffer, sweepDispatch } = require('../services/dispatch.service.js');

const SWEEP_MS = Number(process.env.DISPATCH_SWEEP_MS || 3000);

function startDispatchWorker() {
  const worker = new Worker(
    'dispatch',
    async (job) => {
      if (job.name === 'dispatch-order') return dispatchOrder(job.data.orderId);
      if (job.name === 'offer-timeout') {
        return expireOffer(job.data.offerId, job.data.orderId, job.data.attempt || 1);
      }
      return null;
    },
    { connection: bullConnection, concurrency: 10 }
  );

  worker.on('failed', (job, err) => {
    console.error(`[DispatchWorker] ${job?.name} (${job?.id}) failed:`, err.message);
  });

  let sweeping = null;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = sweepDispatch()
      .catch((err) => console.error('[Sweeper] failed:', err.message))
      .finally(() => {
        sweeping = null;
      });
  }, SWEEP_MS);

  console.log('BullMQ Dispatch Worker started');
  return {
    async close() {
      clearInterval(timer);
      await sweeping;
      await worker.close();
    },
  };
}

module.exports = { startDispatchWorker };
