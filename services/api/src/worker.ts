import { Queue, Worker } from 'bullmq';
import { createDeps } from './deps.js';
import { JOBS, type JobName } from './jobs/handlers.js';

/**
 * Background worker: one BullMQ queue, scheduled jobs from JOBS. Run as its
 * own process (npm run worker) so jobs never slow the API. Several workers
 * can run; BullMQ hands each job to one of them. Times are Africa/Cairo.
 */
const deps = await createDeps();
if (!deps.config.redisUrl) throw new Error('The worker needs REDIS_URL');
const connection = { url: deps.config.redisUrl };
const QUEUE = 'tadfuq-jobs';

const queue = new Queue(QUEUE, { connection });
for (const [name, job] of Object.entries(JOBS)) {
  await queue.upsertJobScheduler(name, { pattern: job.every, tz: 'Africa/Cairo' }, { name, opts: { removeOnComplete: 200, removeOnFail: 500 } });
}

const worker = new Worker(QUEUE, async (job) => {
  const def = JOBS[job.name as JobName];
  if (!def) throw new Error(`Unknown job ${job.name}`);
  return def.run(deps);
}, { connection, concurrency: 2 });

worker.on('completed', (job, result) => console.log(JSON.stringify({ job: job.name, status: 'completed', result })));
worker.on('failed', (job, err) => console.error(JSON.stringify({ job: job?.name, status: 'failed', error: err.message })));
console.log(`worker started: ${Object.keys(JOBS).join(', ')}`);

const stop = async () => { await worker.close(); await queue.close(); await deps.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
