// Transactions of the desk while Postgres comes and goes: no transfer may be kept by half, none may be lost that the
// thread was told is kept, none may appear that it was told is not, and after every outage the threads go on.
// Usage: bash apps/gateway-blood/dev/check.sh transactions [seconds]
// The database is one of its own on that server, made and dropped here.
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, SCRATCH } = process.env;
const GATEWAY_CATALOGUE =
	process.env.GATEWAY_CATALOGUE ?? `${WT}/apps/gateway-blood/catalogue.json`;
const PROBE = `${SCRATCH}/probe`;
execFileSync(
	"blood",
	["build", "--dev", "gateway.desk_probe.main", "-o", PROBE],
	{
		cwd: `${WT}/apps/gateway-blood`,
		stdio: "inherit",
	},
);
const { Client } = createRequire(`${WT}/packages/db/package.json`)("pg");
const seconds = Number(process.argv[2] ?? 20);
// The first one is that of the check's Redis.
const port = Number(process.env.CHECK_PORTS ?? 14_259) + 1;
const server = new URL(process.env.DATABASE_URL);
const name = `probe_${port}`;

const admin = new Client({ connectionString: server.href });
await admin.connect();
await admin.query(`drop database if exists ${name} with (force)`);
await admin.query(`create database ${name}`);
const own = new URL(server.href);
own.pathname = `/${name}`;
const db = new Client({ connectionString: own.href });
await db.connect();
await db.query(
	"create table probe_account (id int primary key, amount int not null)",
);
await db.query("create table probe_journal (id text)");
await db.query(
	"insert into probe_account select n, 1000 from generate_series(0, 499) n",
);

let mode = "open";
const pairs = new Set();
const door = net.createServer((client) => {
	if (mode === "shut") {
		client.resetAndDestroy();
		return;
	}
	const far = net.connect(Number(server.port), server.hostname);
	const pair = [client, far];
	pairs.add(pair);
	for (const [from, to] of [pair, pair.toReversed()]) {
		from.on("error", () => {});
		from.on("close", () => {
			to.destroy();
			pairs.delete(pair);
		});
		from.pipe(to);
	}
});
await new Promise((resolve) => {
	door.listen(port, "127.0.0.1", resolve);
});
own.port = String(port);
const probe = spawn(PROBE, [], {
	env: {
		...process.env,
		GATEWAY_CATALOGUE,
		DATABASE_URL: `${own.href}?sslmode=disable`,
		DATABASE_POOL_MAX: "6",
		PROBE_SECONDS: String(seconds),
	},
	stdio: ["ignore", "pipe", "ignore"],
});
let said = "";
probe.stdout.on("data", (data) => {
	said += data;
});
const ended = new Promise((resolve) => {
	probe.on("exit", (code, signal) => resolve(signal ?? code));
});
const by = Date.now() + seconds * 1000 - 3000;
let outages = 0;
while (Date.now() < by) {
	await sleep(300 + Math.random() * 500);
	outages++;
	// Some lose one connection in the middle of whatever it does, others all of them, and nobody comes in for a while.
	const all = [...pairs];
	const hit = outages % 3 === 0 ? all : all.slice(0, 1);
	mode = outages % 3 === 0 ? "shut" : "open";
	for (const [client, far] of hit) {
		client.destroy();
		far.destroy();
	}
	await sleep(outages % 3 === 0 ? 400 : 0);
	mode = "open";
}
const code = await Promise.race([
	ended,
	sleep(seconds * 1000 + 60_000).then(() => "never"),
]);
probe.kill("SIGKILL");

const counts = {};
const told = {
	kept: new Set(),
	lost: new Set(),
	hurried: new Set(),
	unsure: new Set(),
};
let slowest = 0;
// Beside them stand the lines of the process log.
for (const [, word, id, ms] of said.matchAll(
	/^(kept|lost|hurried|unsure) (\S+) (\d+)$/gm,
)) {
	counts[word] = (counts[word] ?? 0) + 1;
	told[word].add(id);
	slowest = Math.max(slowest, Number(ms));
}
const journal = (await db.query("select id from probe_journal")).rows.map(
	(row) => row.id,
);
const {
	rows: [{ sum }],
} = await db.query("select sum(amount)::int as sum from probe_account");
const {
	rows: [{ open }],
} = await db.query(
	"select count(*)::int as open from pg_stat_activity where datname = $1 and state like 'idle in transaction%'",
	[name],
);
const written = new Set(journal);
const findings = {
	"ended with 0": code === 0,
	"no money came or went": sum === 500_000,
	"every transfer is there once": written.size === journal.length,
	"what was kept is there": [...told.kept].every((id) => written.has(id)),
	"what was not kept is not": [...told.lost, ...told.hurried].every(
		(id) => !written.has(id),
	),
	"nothing hangs": slowest < 12_000 && open === 0,
	"it goes on after an outage": told.kept.size > 24 * seconds,
};
console.log(JSON.stringify({ ...counts, outages, slowest_ms: slowest }));
let failed = 0;
for (const [what, ok] of Object.entries(findings)) {
	failed += ok ? 0 : 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
}
door.close();
await db.end();
await admin.query(`drop database if exists ${name} with (force)`);
await admin.end();
process.exit(failed > 0 ? 1 : 0);
