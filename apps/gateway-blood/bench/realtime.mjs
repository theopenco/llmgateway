// Many realtime sessions at once that talk for minutes, with one gateway after the other: memory, processor, how long a
// piece of sound takes through the gateway, and whether sockets, leases or open rows are left behind.
//   PARITY_WORKTREE=… PARITY_SCRATCH=… PARITY_SLOT=… GATEWAY_BLOOD_BIN=… GATEWAY_CATALOGUE=… node bench/realtime.mjs
// SESSIONS=300 SECONDS=180 ROUNDS=2 SIDES=ts,blood
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";

import { speakerOf } from "../parity/lib/realtime-providers.mjs";
import {
	clean,
	endOf,
	gateway,
	openDatabase,
	pause,
	PROVIDER,
	redisFor,
	WebSocket,
	WebSocketServer,
} from "../parity/lib/realtime-stage.mjs";
import {
	ROTATING_TENANTS,
	rotatingTenant,
	token,
} from "../parity/lib/seed.mjs";

const run = promisify(execFile);
const SESSIONS = Number(process.env.SESSIONS ?? 300);
const SECONDS = Number(process.env.SECONDS ?? 180);
const ROUNDS = Number(process.env.ROUNDS ?? 2);
const SIDES = (process.env.SIDES ?? "ts,blood").split(",");
/** A tenth of a second of sound, as clients send it. */
const SOUND = Buffer.alloc(4_800, 1).toString("base64");
const EVERY_MS = Number(process.env.EVERY_MS ?? 100);
const TURN_MS = 10_000;

const append = (id) => ({
	type: "input_audio_buffer.append",
	event_id: id,
	audio: SOUND,
});
/** What a client of each kind says to begin, all the time, and once in a while. */
const KINDS = {
	openai: {
		path: "/v1/realtime?model=gpt-realtime",
		say: append,
		now: () => ({ type: "response.create" }),
	},
	gemini: {
		path: "/v1/realtime?model=gemini-3.1-flash-live-preview",
		first: { setup: { generationConfig: { responseModalities: ["AUDIO"] } } },
		say: () => ({
			realtimeInput: {
				audio: { data: SOUND, mimeType: "audio/pcm;rate=24000" },
			},
		}),
		now: () => ({ realtimeInput: { text: "hi" } }),
	},
	live: {
		path: "/v1/live/sessions?model=gpt-live-1.2",
		first: { type: "session.start", session: {} },
		say: null,
		now: () => ({ type: "session.input_audio.append", audio: SOUND }),
	},
	elevenlabs: {
		path: "/v1/realtime?model=scribe-v3-live",
		say: append,
		now: () => ({ type: "input_audio_buffer.commit" }),
	},
};
/** Most sessions are calls with OpenAI. */
const kindOf = (i) => ["gemini", "live", "elevenlabs"][i % 10] ?? "openai";

const provided = new Set();

async function provider() {
	const sockets = new WebSocketServer({ noServer: true });
	for (const [scheme, port] of [
		["http", PROVIDER],
		["https", PROVIDER - 2],
	]) {
		const server = createServer((_, response) => response.writeHead(404).end());
		server.on("upgrade", (request, socket, head) => {
			const url = request.url.startsWith("/")
				? `${scheme}://${request.headers.host}${request.url}`
				: request.url;
			sockets.handleUpgrade(request, socket, head, (link) => {
				const state = { item: { seconds: 1 } };
				const speaker = speakerOf(url);
				const say = (event) => link.send(JSON.stringify(event));
				provided.add(link);
				link.on("error", () => {});
				link.on("close", () => provided.delete(link));
				link.on("message", (data) => {
					const event = JSON.parse(data.toString());
					if (event.type === "input_audio_buffer.append") {
						say({
							type: "response.output_audio.delta",
							event_id: event.event_id,
							delta: SOUND,
						});
					}
					speaker.answer(event, say, state);
				});
				for (const event of speaker.greeting) {
					say(event);
				}
			});
		});
		await new Promise((resolve) => {
			server.listen(port, "127.0.0.1", resolve);
		});
	}
}

/** Opens a session that talks until `stop`. */
async function call(port, i, tally) {
	const { path, first, say, now } = KINDS[kindOf(i)];
	const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
		headers: {
			Authorization: `Bearer ${token(rotatingTenant(i % ROTATING_TENANTS))}`,
			"x-forwarded-for": "203.0.113.7",
		},
	});
	const timers = [];
	const count = (name) => {
		tally.counts[name] = (tally.counts[name] ?? 0) + 1;
	};
	const over = new Promise((resolve) => {
		socket.on("close", (code) => {
			timers.forEach(clearInterval);
			tally.open--;
			count(`ended ${code}`);
			resolve();
		});
	});
	socket.on("error", (error) => count(error.message));
	socket.on("message", (data) => {
		tally.heard++;
		const text = data.toString();
		if (text.includes("output_audio.delta")) {
			const since = /"event_id":"t([\d.]+)"/.exec(text)?.[1];
			if (since) {
				tally.waits.push(performance.now() - Number(since));
			}
		} else if (text.includes('"type":"error"')) {
			count(JSON.parse(text).error?.code ?? "error");
		}
	});
	await new Promise((resolve) => {
		socket.once("open", resolve);
		socket.once("error", resolve);
	});
	if (socket.readyState !== WebSocket.OPEN) {
		return { socket, over: Promise.resolve() };
	}
	tally.open++;
	const send = (event) => {
		if (socket.readyState === WebSocket.OPEN) {
			tally.said++;
			socket.send(JSON.stringify(event));
		}
	};
	if (first) {
		send(first);
	}
	await pause(100);
	if (say) {
		timers.push(
			setInterval(() => send(say(`t${performance.now()}`)), EVERY_MS),
		);
	}
	timers.push(setInterval(() => send(now()), TURN_MS));
	return { socket, over };
}

/** Memory in megabytes, processor time in seconds and connections of a process. */
async function weigh(pid) {
	const { stdout } = await run("ps", ["-o", "rss=,time=", "-p", String(pid)]);
	const [rss, time] = stdout.trim().split(/\s+/);
	const seconds = time
		.split(":")
		.reduce((sum, part) => sum * 60 + Number(part), 0);
	// macOS compresses the memory of processes that wait, which `rss` leaves out.
	const { stdout: said } = await run("footprint", ["-p", String(pid)]).catch(
		() => ({ stdout: "" }),
	);
	const [, size, unit] = /Footprint: ([\d.]+) (KB|MB|GB)/.exec(said) ?? [
		null,
		rss,
		"KB",
	];
	const mb = Number(size) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit];
	const { stdout: files } = await run("lsof", [
		"-nP",
		"-a",
		"-p",
		String(pid),
		"-iTCP",
	]).catch((error) => error);
	const sockets = files
		.split("\n")
		.filter((line) => /ESTABLISHED|CLOSE_WAIT|FIN_WAIT/.test(line)).length;
	return { mb, seconds, sockets };
}

const shown = (value) => value.toFixed(value < 10 ? 2 : 0);

/** One gateway: sessions that talk, end in every way, and what is left. */
async function measure(kind, side, { db, url }, { client: redis }) {
	const stage = await gateway(kind, side, url, {
		REALTIME_MAX_SESSIONS_PER_ORG: "1000",
		REALTIME_MAX_SESSIONS_PER_KEY: "1000",
		REALTIME_LIVE_CLOSE_TIMEOUT_MS: "3000",
		REALTIME_UPSTREAM_HANDSHAKE_TIMEOUT_MS: "10000",
	});
	const { pid } = stage.child;
	const idle = await weigh(pid);
	console.log(
		`${kind}: idle ${shown(idle.mb)} MB, ${idle.sockets} connections`,
	);
	let isClean = true;
	for (let round = 1; round <= ROUNDS; round++) {
		const tally = { open: 0, heard: 0, said: 0, waits: [], counts: {} };
		const calls = [];
		for (let i = 0; i < SESSIONS; i += 10) {
			const some = Array.from({ length: Math.min(10, SESSIONS - i) }, (_, j) =>
				call(stage.port, i + j, tally),
			);
			calls.push(...(await Promise.all(some)));
		}
		const began = await weigh(pid);
		const heard = tally.heard;
		const said = tally.said;
		tally.waits = [];
		const since = performance.now();
		let most = 0;
		while (performance.now() - since < SECONDS * 1_000) {
			await pause(5_000);
			most = Math.max(most, (await weigh(pid)).mb);
		}
		const talked = await weigh(pid);
		const seconds = (performance.now() - since) / 1_000;
		const waits = tally.waits.sort((a, b) => a - b);
		const at = (share) => shown(waits[Math.floor(waits.length * share)] ?? 0);
		console.log(
			`${kind}: round ${round}, ${tally.open} sessions for ${shown(seconds)} s: ${shown(talked.mb)} MB now, ${shown(most)} at most; ` +
				`${shown(((talked.seconds - began.seconds) / seconds) * 100)} % of a core; ${shown((tally.said - said) / seconds)} events in and ${shown((tally.heard - heard) / seconds)} out a second; ` +
				`there and back ${at(0.5)} ms in the middle, ${at(0.99)} at 99 %; ${talked.sockets} connections`,
		);
		// A third says goodbye, a third is gone, a third is left by the provider.
		for (const [i, { socket }] of calls.entries()) {
			if (i % 3 === 0) {
				socket.close(1000);
			} else if (i % 3 === 1) {
				socket.terminate();
			}
		}
		await pause(1_000);
		for (const link of provided) {
			link.terminate();
		}
		await pause(4_000);
		// ElevenLabs is connected again.
		for (const { socket } of calls) {
			socket.close(1000);
		}
		await Promise.race([
			Promise.all(calls.map(({ over }) => over)),
			pause(30_000),
		]);
		await pause(8_000);
		const after = await weigh(pid);
		const { rows } = await db.query(
			"select status, count(*)::int as n from realtime_session group by 1 order by 1",
		);
		const { rows: billed } = await db.query(
			"select count(*)::int as n, sum(cost)::text as cost from log",
		);
		let leases = 0;
		for (const key of await redis.keys("realtime:leases:*")) {
			leases += await redis.zcard(key);
		}
		await db.query("delete from log");
		await db.query("delete from realtime_session");
		const open = rows.find(({ status }) => status === "open")?.n ?? 0;
		isClean &&= leases === 0 && open === 0 && provided.size === 0;
		console.log(
			`${kind}: after round ${round} ${shown(after.mb)} MB, ${after.sockets} connections, ${provided.size} at the provider, ${leases} leases, ` +
				`sessions ${rows.map(({ status, n }) => `${status} ${n}`).join(", ")}; ${billed[0].n} rows for ${billed[0].cost}; ${JSON.stringify(tally.counts)}`,
		);
	}
	stage.stop();
	console.log(`${kind}: ended with ${await endOf(stage.child)}`);
	return isClean;
}

let isClean = true;
try {
	const store = await openDatabase();
	await store.db.query("update organization set credits = '100000'");
	await provider();
	for (const [side, kind] of SIDES.entries()) {
		isClean =
			(await measure(kind, side, store, await redisFor(side))) && isClean;
	}
} finally {
	await clean();
}
process.exit(isClean ? 0 : 1);
