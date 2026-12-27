// routing/*: projects with settings of their own for how requests are routed: weights, thresholds, priorities, retries, time
// limits, how far back the metrics go, and how long a provider is kept.
import { casesWith, HELLO, SYSTEM } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { measured } from "../lib/metrics.mjs";
import { FOUR, FOUR_PROVIDERS, MANY, textModels } from "../lib/providers.mjs";
import { orgId, ROUTING_TENANTS } from "../lib/seed.mjs";

const { chat, both } = casesWith({
	env: "licensed",
	model: FOUR.id,
	upstream: speak(),
});
const [FIRST, SECOND, THIRD] = FOUR_PROVIDERS;
const SESSION = { "x-session-id": "s1" };
const HISTORY = [
	{ uptime: 97, latencyMs: 900, tokensPerSecond: 40 },
	{ uptime: 72, latencyMs: 200, tokensPerSecond: 90 },
	{ uptime: 99, latencyMs: 300, tokensPerSecond: 200 },
];
const NAMED = `${SECOND}/${FOUR.id}`;
const LONG = [SYSTEM, { role: "user", content: "word ".repeat(9_000) }];
const drawing = textModels.find(({ output }) => output?.includes("image"));
const pin = (key, provider) => async (redis) =>
	await redis.set(key, JSON.stringify({ providerId: provider }), "EX", 3000);
const all =
	(...steps) =>
	async (...given) => {
		for (const step of steps) {
			await step(...given);
		}
	};

for (const tenant of Object.keys(ROUTING_TENANTS)) {
	const run = (name, body, options = {}) =>
		chat(`routing/${tenant}/${name}`, body, {
			tenant,
			coldOnly: true,
			...options,
		});
	const history = measured(FOUR.id, HISTORY);
	both(`routing/${tenant}/standard`, {}, { tenant });
	both(`routing/${tenant}/measured`, {}, { tenant, ...history });
	run("measured-many", { model: MANY.id }, measured(MANY.id, HISTORY));
	run("measured-long", { messages: LONG, stream: true }, history);
	run("measured-tier", { service_tier: "priority" }, history);
	for (const routing of ["price", "latency"]) {
		run(`by-${routing}`, { routing, stream: true }, history);
	}
	run("targets", { preferred_max_latency: 0.5, stream: true }, history);
	run("named", { model: NAMED }, history);
	run("named-session", { model: NAMED }, { ...history, headers: SESSION });
	run("session", {}, { ...history, headers: SESSION });
	run("auto", { model: "auto" });
	run("auto-session", { model: "auto", stream: true }, { headers: SESSION });
	if (drawing) {
		run("drawing", { model: drawing.id });
	}
	const session = `session_provider:${orgId(tenant)}:${FOUR.id}:s1`;
	const preferred = `preferred_provider:${orgId(tenant)}:${FOUR.id}`;
	for (const [name, provider] of [
		["poor", SECOND],
		["good", FIRST],
		["ruled-out", THIRD],
	]) {
		run(
			`session-pinned-${name}`,
			{},
			{
				...history,
				before: all(history.before, pin(session, provider)),
				headers: SESSION,
			},
		);
		run(
			`preferred-${name}`,
			{},
			{ ...history, before: all(history.before, pin(preferred, provider)) },
		);
	}
	run("all-fail", {}, { upstream: fail(500) });
	run(
		"two-fail-stream",
		{ stream: true },
		{ upstream: [fail(500), fail(502), speak()] },
	);
	run(
		"second-try-session",
		{},
		{ headers: SESSION, upstream: [fail(500), speak()] },
	);
	run(
		"second-try-conversation",
		{ messages: LONG },
		{ upstream: [fail(500), speak()] },
	);
	run(
		"history-of-a-conversation",
		{ messages: [...LONG, { role: "assistant", content: "Ok" }, HELLO] },
		history,
	);
}
for (const tenant of [
	"routing_impatient",
	"routing_impatient_whole",
	"routing_impatient_odd",
]) {
	for (const stream of [false, true]) {
		chat(
			`routing/${tenant}/slow${stream ? "-stream" : ""}`,
			{ stream },
			{
				tenant,
				coldOnly: true,
				upstream: [speak({}, { delayMs: 1_600 }), speak()],
			},
		);
	}
}
