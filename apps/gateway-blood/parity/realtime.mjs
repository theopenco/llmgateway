// Plays whole realtime sessions over WebSockets with the TypeScript gateway and with Blood, and compares what the client
// hears, what the provider is asked and told, how both connections end, the Redis commands, and the rows and balances that are left.
//   PARITY_WORKTREE=… PARITY_SCRATCH=… PARITY_SLOT=… GATEWAY_BLOOD_BIN=… GATEWAY_CATALOGUE=… node parity/realtime.mjs [parts of names, with commas]
// SHOW=1 prints what TypeScript did, WIDE=1 whole lines, SIDES=ts,ts compares TypeScript with itself.
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import path from "node:path";

import { REQUESTED } from "./corpus/refused.mjs";
import { sessions } from "./corpus/sessions.mjs";
import { speakerOf } from "./lib/realtime-providers.mjs";
import {
	base,
	clean,
	endOf,
	gateway,
	openDatabase,
	pause,
	PROVIDER,
	redisFor,
	WebSocket,
	WebSocketServer,
	certified,
} from "./lib/realtime-stage.mjs";
import { invalidateTables, token } from "./lib/seed.mjs";
import { SCRATCH } from "./lib/stack.mjs";
import { isBackgroundKey } from "./lib/state.mjs";
import { createServer as createSecureServer } from "node:https";

const only = (process.argv[2] ?? "").split(",");
const SIDES = (process.env.SIDES ?? "ts,blood").split(",");
const PARTS = [
	"minted",
	"heard",
	"others",
	"ended",
	"asked",
	"told",
	"farewell",
	"redis",
	"rows",
	"balances",
];
/** Where the provider speaks TLS itself. */
const SECURE = PROVIDER + 1;
const CERTIFIED = certified();
/** What each group of cases changes. The gateways read most of it only when they start. */
const GROUPS = {
	usual: { REALTIME_LIVE_CLOSE_TIMEOUT_MS: "1500" },
	short: {
		REALTIME_MAX_SESSION_SECONDS: "4",
		REALTIME_DRAIN_TIMEOUT_MS: "400",
		REALTIME_LIVE_CLOSE_TIMEOUT_MS: "400",
		REALTIME_PING_INTERVAL_MS: "900",
		REALTIME_MAX_BUFFERED_BYTES: "300000",
		REALTIME_BACKPRESSURE_TIMEOUT_MS: "800",
		REALTIME_MAX_SESSIONS_PER_KEY: "1",
		REALTIME_MAX_SESSIONS_PER_ORG: "2",
	},
	poor: {
		REALTIME_MAX_SESSION_SPEND_USD: "0.001",
		LLM_OPENAI_BASE_URL: base,
		LLM_AZURE_BASE_URL: base,
		LLM_GOOGLE_AI_STUDIO_BASE_URL: base,
		LLM_ELEVENLABS_BASE_URL: base,
	},
	guarded: { ALLOW_INSECURE_PROVIDER_URLS: "false" },
	off: { REALTIME_DISABLED: "true" },
	broken: {},
	// Nothing is redirected: TLS as with a real provider.
	secure: { NODE_EXTRA_CA_CERTS: CERTIFIED.authority },
	away: {},
	stop: { REALTIME_SHUTDOWN_GRACE_PERIOD_MS: "1000" },
};
/** Groups whose cases each get processes of their own. */
const ENDS = new Set(["away", "stop"]);
const ownKey = (key) => ({
	project: { mode: "api-keys" },
	providerKeys: [key],
});
const OWNED = {
	rtowned: ownKey({ provider: "openai", base_url: base }),
	rtownedazure: ownKey({ provider: "azure", base_url: base }),
	rtsecure: ownKey({
		provider: "azure",
		base_url: `https://localhost:${SECURE}`,
	}),
	rtinside: ownKey({ provider: "azure", base_url: "https://10.0.0.1" }),
	rtlogin: ownKey({ provider: "azure", base_url: REQUESTED.login }),
	rtunknown: ownKey({ provider: "openai", base_url: REQUESTED.unknown }),
	rtreserved: ownKey({ provider: "openai", base_url: REQUESTED.reserved }),
};
const failures = [];
/** Ids and times are new every time. */
const settled = (found) =>
	String(found)
		.replace(/event_lmg_\d+_\d+/g, "event_lmg_ID")
		.replace(
			/(x-request-id: |x-request-id\||"request_?[iI]d":")\w{40}\b/gi,
			"$1NEW",
		)
		.replace(/(lgr|(?:sess|item)_lmg)_[0-9A-Za-z]{20}/g, "$1_ID")
		.replace(/llmgw_\w{16}/g, "llmgw_ID")
		.replace(/ek_[\w-]{43}/g, "ek_SECRET")
		.replace(/client-secrets:[0-9a-f]{64}/g, "client-secrets:HASH")
		.replace(/Sec-WebSocket-Key: \S+/g, "Sec-WebSocket-Key: KEY")
		.replace(/(Sec-WebSocket-Accept(: |\|))[^|\s]+/g, "$1PROOF")
		.replace(
			/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
			"UUID",
		)
		.replace(/\b1[789]\d{11}(\.\d+)?\b/g, "MS")
		.replace(/\b1[789]\d{8}\b/g, "S")
		.replace(/"(createdAt|updatedAt|timestamp)":("[^"]+"|\w+)/g, '"$1":"T"')
		.replace(/"id":"\w{20}"/g, '"id":"ID"')
		.replace(/"duration\w*":\d+/g, '"duration":N');
/** What a gateway asks whether somebody calls it or not. */
const BY_ITSELF =
	/^(info|ping|client|select|hello|quit)\b|swr:v2:|env-inventory|blood/i;

function commandsOf(monitor, ids) {
	const read = new Set();
	return (
		monitor
			.take()
			.map(({ args }) => [args[0].toLowerCase(), ...args.slice(1)].join(" "))
			.filter((text) => !BY_ITSELF.test(text))
			.map((text) =>
				settled(named(text, ids)).replace(/SESSION:\w{12}\b/g, "SESSION:ID"),
			)
			// Two checks that ask for the same row at the same moment share the answer in TypeScript (`packages/cache/src/swr.ts`),
			// so how often one is read depends on how fast the client goes on.
			.filter(
				(text) =>
					!/^m?get drizzle:cache:/.test(text) ||
					(!read.has(text) && read.add(text)),
			)
			.sort()
	);
}

const named = (text, ids) =>
	ids.reduce((left, id) => left.replaceAll(id, "SESSION"), text);

/** What a provider in trouble does with a request. False when it is not in trouble. */
function misbehaves(socket, how) {
	if (how.is_silent) {
		return true;
	}
	if (how.hangs_up) {
		socket.destroy();
		return true;
	}
	if (how.status) {
		socket.end(`HTTP/1.1 ${how.status} No\r\nContent-Length: 2\r\n\r\nno`);
		return true;
	}
	if (how.is_wrong) {
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\n\r\n",
		);
		return true;
	}
	return false;
}

/** The provider: every connection belongs to the case that is played. */
async function provider(state) {
	const [prompt, mute] = [true, false].map(
		(autoPong) => new WebSocketServer({ noServer: true, autoPong }),
	);
	const upgrade = (scheme) => (request, socket, head) => {
		const { rawHeaders, method, headers } = request;
		const url = request.url.startsWith("/")
			? `${scheme}://${headers.host}${request.url}`
			: request.url;
		const lines = [`${method} ${url}`];
		for (let i = 0; i < rawHeaders.length; i += 2) {
			lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
		}
		const mine = state.now;
		if (!mine) {
			socket.destroy();
			return;
		}
		mine.asked.push(lines.join(" | "));
		socket.on("error", () => {});
		const how = mine.item.provider ?? {};
		if (misbehaves(socket, how)) {
			return;
		}
		(how.isMute ? mute : prompt).handleUpgrade(
			request,
			socket,
			head,
			(link) => {
				mine.link = link;
				mine.isXai = url.includes("grok");
				mine.open++;
				const speaker = speakerOf(url);
				const say = (event) => link.send(JSON.stringify(event));
				link.on("error", () => {});
				link.on("message", (data) => {
					mine.told.push(data.toString());
					mine.wake();
					speaker.answer(JSON.parse(data.toString()), say, mine);
				});
				link.on("close", (code, reason) => {
					mine.open--;
					mine.farewell.push(`${code} ${reason}`);
					mine.wake();
				});
				for (const event of speaker.greeting) {
					say(event);
				}
			},
		);
	};
	// TypeScript connects to the second port when it means TLS, see `lib/preload.mjs`. Blood names the scheme.
	const refuse = (_, response) => response.writeHead(404).end();
	for (const [server, scheme, port] of [
		[createServer(refuse), "http", PROVIDER],
		[createServer(refuse), "https", PROVIDER - 2],
		[createSecureServer(CERTIFIED, refuse), "wss", SECURE],
	]) {
		server.on("upgrade", async (...args) => {
			await pause(state.now?.item.provider?.waits ?? 0);
			upgrade(scheme)(...args);
		});
		await new Promise((resolve) => {
			server.listen(port, "127.0.0.1", resolve);
		});
	}
}

/** The bare answer to a request that no client library would send. */
async function rawAnswer(port, item) {
	const socket = connect(port, "127.0.0.1");
	const headers = {
		...{ Host: "gateway", Upgrade: "websocket", Connection: "Upgrade" },
		"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
		"Sec-WebSocket-Version": "13",
		"x-forwarded-for": "203.0.113.7",
		...item.headers,
	};
	const lines = Object.entries(headers).map((pair) => `${pair.join(": ")}\r\n`);
	socket.write(
		`${item.method ?? "GET"} ${item.path} HTTP/1.1\r\n${lines.join("")}\r\n`,
	);
	let answer = "";
	for await (const data of socket) {
		answer += data;
	}
	return answer;
}

/** Opens a connection. `over` answers how it ended, or how the gateway refused it. */
function dial(port, item, { onHeard, onUpgrade }) {
	const socket = new WebSocket(
		`ws://127.0.0.1:${port}${item.path}`,
		item.protocols ?? [],
		{
			autoPong: !item.isMute,
			headers: {
				"User-Agent": "parity",
				"x-forwarded-for": "203.0.113.7",
				...item.headers,
			},
		},
	);
	const over = new Promise((resolve) => {
		socket.on("unexpected-response", async (_, response) => {
			let body = "";
			for await (const data of response) {
				body += data;
			}
			const lines = response.rawHeaders.join("|");
			resolve(
				`${response.statusCode} ${response.statusMessage} ${lines} ${body}`,
			);
			socket.terminate();
		});
		socket.on("close", (code, reason) => resolve(`${code} ${reason}`));
	});
	socket.on("error", () => {});
	socket.on("upgrade", (response) => onUpgrade(response.rawHeaders.join("|")));
	socket.on("message", (data, isBinary) =>
		onHeard(`${isBinary ? "binary " : ""}${data}`),
	);
	return { socket, over };
}

async function mint(port, item) {
	const response = await fetch(
		`http://127.0.0.1:${port}/v1/realtime/client_secrets`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-forwarded-for": "203.0.113.7",
				authorization: `Bearer ${token(item.secretOf ?? "t01")}`,
			},
			body: JSON.stringify(item.secret),
		},
	);
	const body = await response.text();
	return {
		said: settled(
			`${response.status} ${response.headers.get("content-type")} ${body}`,
		),
		value: response.ok ? JSON.parse(body).value : "none",
	};
}

/** The case with the secret it asks for. */
const unlocked = (item, value) => ({
	...item,
	protocols: item.protocols?.map((name) =>
		name === "SECRET" ? `openai-insecure-api-key.${value}` : name,
	),
	headers: item.secretHeader
		? { Authorization: `Bearer ${value}` }
		: item.headers,
});

/** What a step does to one of the connections or to the account. */
async function act(step, { stage, item, mine, said, others, socket }) {
	const { link } = mine;
	const written = (event) =>
		typeof event === "string" ? event : JSON.stringify(event);
	if (step.send) {
		socket.send(written(step.send));
	}
	if (step.bytes) {
		socket.send(step.bytes);
	}
	if (step.pieces) {
		const whole = Buffer.from(step.pieces);
		socket.send(whole.subarray(0, 20), { fin: false, binary: false });
		socket.ping();
		socket.send(whole.subarray(20), { fin: true, binary: false });
	}
	if (step.raw) {
		socket._socket.write(step.raw);
	}
	if (step.tell) {
		link?.send(written(step.tell));
	}
	for (let i = 0; i < (step.flood ?? 0); i++) {
		link?.send(
			JSON.stringify({
				type: "response.output_audio.delta",
				delta: "A".repeat(100_000),
			}),
		);
	}
	if (step.deaf) {
		socket.pause();
	}
	if (step.deaf === false) {
		socket.resume();
	}
	if (step.also) {
		const also = {
			...step.also,
			protocols: step.also.protocols && item.protocols,
		};
		let opened = () => {};
		const isOpen = new Promise((resolve) => (opened = resolve));
		const other = dial(stage.port, also, {
			onUpgrade: (lines) => opened(`a second session: ${lines}`),
			onHeard: () => {},
		});
		others.push(other);
		said.others.push(settled(await Promise.race([isOpen, other.over])));
	}
	if (step.change || step.redis) {
		await stage.change(step);
	}
	if (step.leave) {
		socket.close(...step.leave);
	}
	if (step.vanish) {
		socket.terminate();
	}
	if (step.provider?.leave) {
		link?.close(...step.provider.leave);
	}
	if (step.provider?.vanish) {
		link?.terminate();
	}
	if (step.provider?.raw) {
		link?._socket.write(step.provider.raw);
	}
	if (step.stop) {
		stage.stop();
	}
}

/** Plays one case with one gateway. */
async function play(stage, given, state) {
	const mine = {
		item: given,
		asked: [],
		told: [],
		farewell: [],
		open: 0,
		link: null,
		wake: () => {},
	};
	state.now = mine;
	const said = { minted: "", heard: [], others: [], ended: "" };
	let item = given;
	if (item.secret) {
		const { said: minted, value } = await mint(stage.port, item);
		said.minted = minted;
		item = unlocked(item, value);
	}
	if (item.between) {
		await stage.change(item.between);
	}
	if (item.isRaw) {
		said.ended = settled(await rawAnswer(stage.port, item));
		return { ...said, ...results(mine) };
	}
	if (item.stopsAfter) {
		setTimeout(stage.stop, item.stopsAfter);
	}
	if (item.stopsAfter) {
		setTimeout(stage.stop, item.stopsAfter);
	}
	const { socket, over } = dial(stage.port, item, {
		onUpgrade: (lines) => said.heard.push(settled(lines)),
		onHeard: (event) => {
			said.heard.push(settled(event));
			mine.wake();
		},
	});
	void over.then(() => mine.wake());
	const marks = { heard: 1, told: 0 };
	const waitFor = async (list, mark, wanted) => {
		const by = Date.now() + 12_000;
		while (Date.now() < by) {
			const found = list.findIndex(
				(event, i) => i >= marks[mark] && event.includes(wanted),
			);
			if (found >= 0) {
				marks[mark] = found + 1;
				return;
			}
			if (socket.readyState > WebSocket.OPEN) {
				return;
			}
			await Promise.race([
				pause(100),
				new Promise((resolve) => (mine.wake = resolve)),
			]);
		}
		said.heard.push(`never came: ${wanted}`);
	};
	await Promise.race([
		over,
		new Promise((resolve) => socket.once("open", resolve)),
		pause(30_000),
	]);
	const others = [];
	for (const step of item.steps ?? []) {
		if (step.until) {
			await waitFor(said.heard, "heard", step.until);
		}
		if (step.told) {
			await waitFor(mine.told, "told", step.told);
		}
		if (step.wait) {
			await Promise.race([pause(step.wait), over]);
		}
		if (socket.readyState !== WebSocket.OPEN) {
			break;
		}
		await act(step, { stage, item, mine, said, others, socket });
	}
	said.ended = settled(
		String(await Promise.race([over, pause(20_000).then(() => "never")])),
	);
	socket.terminate();
	for (const other of others) {
		other.socket.close(1000);
		await Promise.race([other.over, pause(5_000)]);
	}
	for (let i = 0; i < 60 && mine.open > 0; i++) {
		await pause(100);
	}
	return { ...said, ...results(mine) };
}

const results = (mine) => ({
	asked: mine.asked.map(settled),
	told: mine.told.map(settled),
	farewell:
		mine.open > 0
			? [...mine.farewell, "a connection stays open"]
			: mine.farewell,
});

/** Columns that differ between any two sessions. */
const NEW = /(^|_)(id|at)$|^(duration|updated_at|created_at)$/;

async function rows(db) {
	for (let i = 0; i < 200; i++) {
		const open = await db.query(
			"select 1 from realtime_session where status = 'open'",
		);
		if (open.rowCount === 0) {
			break;
		}
		await pause(50);
	}
	await pause(200);
	const found = [];
	const ids = [];
	for (const table of ["realtime_session", "log"]) {
		const { rows: all } = await db.query(
			`select * from ${table} order by created_at, id`,
		);
		for (const row of all) {
			if (table === "realtime_session") {
				ids.push(row.id);
			}
			const kept = Object.entries(row).filter(
				([name, value]) => value !== null && !NEW.test(name),
			);
			found.push(
				settled(`${table} ${JSON.stringify(Object.fromEntries(kept))}`),
			);
		}
		await db.query(`delete from ${table}`);
	}
	return { rows: found.map((row) => named(row, ids)), ids };
}

/** What sessions have cost, wherever it is counted at once, as far as it differs from `before`. */
async function balances(db, before = new Map()) {
	const { rows: all } = await db.query(
		`select id, credits::text as left from organization union all
		 select id, usage::text from api_key union all
		 select id, balance::text from wallet`,
	);
	const found = new Map(all.map((row) => [row.id, row.left]));
	const changed = [...found].filter(([id, left]) => before.get(id) !== left);
	return { found, changed: changed.map((pair) => pair.join(" ")).sort() };
}

/** What differs: the part and the lines that show it. */
function compare(item, [ts, own]) {
	const found = [];
	const most = process.env.WIDE ? 10_000 : 600;
	for (const part of PARTS) {
		if (item.loose?.includes(part)) {
			continue;
		}
		const [wanted, got] = [ts[part], own[part]].map((value) => [value].flat());
		if (part === "redis") {
			const asked = (lines) =>
				lines.filter((line) => !String(line).split(" ").some(isBackgroundKey));
			const [wanted, got] = [
				asked([ts[part]].flat()),
				asked([own[part]].flat()),
			];
			for (const [side, line] of [
				...without(wanted, got).map((text) => [0, text]),
				...without(got, wanted).map((text) => [1, text]),
			]) {
				found.push({
					part,
					text: `  only ${SIDES[side]} asks Redis: ${line.slice(0, most)}`,
				});
			}
			continue;
		}
		for (let i = 0; i < Math.max(wanted.length, got.length); i++) {
			if (wanted[i] === got[i]) {
				continue;
			}
			const lines = [wanted[i], got[i]].map(String);
			const differs = [...lines[0]].findIndex(
				(letter, at) => letter !== lines[1][at],
			);
			const from = Math.max(0, differs - 200);
			const shown = lines.map(
				(line, side) => `  ${SIDES[side]}\t${line.slice(from, from + most)}`,
			);
			found.push({ part, text: `  ${part} ${i}\n${shown.join("\n")}` });
			break;
		}
	}
	return found;
}

async function main() {
	const { db, url } = await openDatabase(OWNED);
	const redis = [await redisFor(0), await redisFor(1)];
	const state = {};
	await provider(state);
	const wanted = sessions().filter(({ name }) =>
		only.some((part) => name.includes(part)),
	);
	const outcome = [];
	const start = async (more) =>
		await Promise.all(
			SIDES.map(async (kind, side) => {
				const made = await gateway(
					kind,
					side,
					url,
					more,
					more === GROUPS.secure,
				);
				return {
					...made,
					change: async ({
						change = [],
						tables = [],
						redis: commands = [],
					}) => {
						for (const statement of change) {
							await db.query(statement);
						}
						const { client } = redis[side];
						await invalidateTables(client, tables);
						for (const command of commands) {
							// Redis says nothing to the one who shuts it down.
							await client.call(...command).catch(() => {});
						}
					},
				};
			}),
		);
	const finish = async (stages, name) => {
		for (const [side, { child, told }] of stages.entries()) {
			child.kill("SIGTERM");
			const code = await endOf(child);
			if (code !== 0) {
				failures.push(`${name}: end of ${SIDES[side]}`);
				console.log(
					`${name}: ${SIDES[side]} ended with ${code}\n${told().slice(-3_000)}`,
				);
			}
		}
	};
	const playBoth = async (item, stages) => {
		const both = [];
		for (const [side, stage] of stages.entries()) {
			await redis[side].client.flushall();
			if (item.before) {
				await stage.change(item.before);
			}
			redis[side].monitor.take();
			const { found: before } = await balances(db);
			const returned =
				item.returnsAfter &&
				pause(item.returnsAfter).then(() => redisFor(side));
			const since = performance.now();
			const said = await play(stage, item, state);
			const ms = Math.round(performance.now() - since);
			for (const statement of item.restore ?? []) {
				await db.query(statement);
			}
			if (item.losesRedis) {
				redis[side].monitor.stop();
				redis[side] = await (returned ?? redisFor(side));
				// TypeScript stores the last seconds of a session only when Redis is back.
				await pause(4_000);
			}
			const { rows: found, ids } = await rows(db);
			const { changed } = await balances(db, before);
			both.push({
				...said,
				rows: found,
				redis: commandsOf(redis[side].monitor, ids),
				balances: changed,
				ms,
			});
			for (const statement of item.after ?? []) {
				await db.query(statement);
			}
		}
		return both;
	};
	const run = async (item, stages) => {
		let both = [];
		let found = [];
		let attempt = 0;
		// What is asked beside a session depends on whether it comes before the next charge or a cache runs out. And now and
		// then TypeScript takes seconds to let go of a provider whose client was refused at the last moment.
		do {
			attempt++;
			both = await playBoth(item, stages);
			found = compare(item, both);
		} while (
			attempt < 3 &&
			!ENDS.has(item.group) &&
			found.length &&
			found.every(({ part }) => ["redis", "farewell"].includes(part))
		);
		const isSame = found.length === 0;
		for (const { text } of found) {
			console.log(text);
		}
		outcome.push({
			name: item.name,
			isSame,
			both: isSame ? both.slice(0, 1) : both,
		});
		if (!isSame) {
			failures.push(item.name);
		}
		console.log(
			`${isSame ? "same     " : "DIFFERENT"} ${item.name}${attempt > 1 ? ` (attempt ${attempt})` : ""} ${both.map(({ ms }) => ms).join("/")} ms, ${both[0].ended.slice(0, 70).replaceAll("\r\n", " ")}`,
		);
		if (process.env.SHOW) {
			console.log(
				JSON.stringify(both[0], null, 1).slice(
					0,
					process.env.WIDE ? 50_000 : 3_000,
				),
			);
		}
	};
	for (const [group, more] of Object.entries(GROUPS)) {
		const cases = wanted.filter((item) => (item.group ?? "usual") === group);
		let stages = [];
		for (const item of cases) {
			stages = stages.length ? stages : await start(more);
			await run(item, stages);
			if (ENDS.has(group)) {
				await finish(stages, item.name);
				stages = [];
			}
		}
		await finish(stages, group);
	}
	writeFileSync(
		path.join(SCRATCH, "realtime.json"),
		JSON.stringify(outcome, null, 1),
	);
	console.log(`${outcome.length} sessions`);
}

try {
	await main();
} finally {
	await clean();
}
console.log(
	failures.length
		? `${failures.length} differences: ${failures.join(", ")}`
		: "no difference",
);
process.exit(failures.length ? 1 : 0);
/** The lines of `list` that `other` does not have, as often as they are missing. */
function without(list, other) {
	const left = [...other];
	return list.filter((line) => {
		const found = left.indexOf(line);
		if (found >= 0) {
			left.splice(found, 1);
		}
		return found < 0;
	});
}
