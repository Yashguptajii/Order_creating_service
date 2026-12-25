const { Queue }=require('bullmq')
const { bullConnection }=require('../config/redis.js')

const dispatchQueue= new Queue ('dispatch',{
    connection:bullConnection,
    defaultJobOptions:{
        attempts:3,
        backoff:{type:'exponential',delay:2000},
        removeOnComplete:500,
        removeOnFail:1000,
    },
});

async function enqueueOrderDispatch(orderId,attempt=1){
    await dispatchQueue.add('dispatch-order',{
        orderId,attempt
    },{
        jobId:`dispatch-${orderId}-${attempt}-${Date.now()}`
    })
}
module.exports={dispatchQueue,enqueueOrderDispatch,}