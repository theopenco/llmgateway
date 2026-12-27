// Runs the compiled worker over a queue of log rows until everything is stored and billed, then ends. Started by
// ../worker.mjs with a database and a Redis of its own.
const root = new URL(`file://${process.env.WT}/`);
const { batchProcessLogs, processLogQueue } = await import(
	new URL("apps/worker/dist/worker.js", root).href
);
const { redisClient, LOG_QUEUE } = await import(
	new URL("packages/cache/dist/index.js", root).href
);

let stored = 0;
for (let idle = 0; idle < 5;) {
	const count = await processLogQueue();
	stored += count;
	idle = count > 0 || (await redisClient.llen(LOG_QUEUE)) > 0 ? 0 : 5;
}
let billed = 0;
for (let count = 1; count > 0;) {
	count = await batchProcessLogs();
	billed += count;
}
// Alerts and settlements that nobody waited for.
await new Promise((resolve) => setTimeout(resolve, 500));
process.stdout.write(`${JSON.stringify({ stored, billed })}\n`);
process.exit(0);
