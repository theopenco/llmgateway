// shared/*: coding sessions a project shares: who takes part, what a new one starts with, and what each answer adds to the
// storage Redis. The gateways run outside of production, as those of licensed/*.
import { createHmac } from "node:crypto";

import { ordinary } from "../lib/answers.mjs";
import { casesWith, CLOCK, HELLO, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { fail, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { HASH_SECRET } from "../lib/links.mjs";
import { FOUR, FOUR_PROVIDERS } from "../lib/providers.mjs";
import { SHARING_TENANTS } from "../lib/seed.mjs";

const { call, chat } = casesWith({
	env: "licensed",
	model: FOUR.id,
	upstream: speak(),
	coldOnly: true,
});
const CODEX = {
	"User-Agent": "codex_cli_rs/0.50.0 (Mac OS 15.0; arm64)",
	"X-Session-Id": "session-1",
};
const CLAUDE = {
	"User-Agent": "claude-cli/2.1.3 (external, cli)",
	"X-Session-Id": "other-1",
};
const EDIT = {
	type: "function",
	function: {
		name: "Edit",
		description: "Edit a file",
		parameters: { type: "object", properties: {} },
	},
};
const PLACE = {
	role: "system",
	content: "You are an agent.\nWorking directory: /srv/shop\nBe brief.",
};
const user = (content) => ({ role: "user", content });

function share(name, body = {}, { headers, ...options } = {}) {
	const more = {
		tenant: "sharing_own",
		headers: { ...CODEX, ...headers },
		...options,
	};
	const whole = {
		tools: [EDIT],
		messages: [PLACE, user("Fix the login bug")],
		...body,
	};
	chat(`shared/${name}`, whole, more);
	chat(`shared/${name}-stream`, { ...whole, stream: true }, more);
}

// Who takes part ----------------------------------------------------------------------------------
for (const tenant of Object.keys(SHARING_TENANTS)) {
	share(`tenant-${tenant}`, {}, { tenant, before: undefined });
}
share("without-tools", { tools: undefined });
share("without-session", {}, { headers: { "X-Session-Id": null } });
share("without-agent", {}, { headers: { "User-Agent": "curl/8" } });
share("automation", {}, { headers: { "X-Source": "n8n" } });
share("openai-sdk", {}, { headers: { "X-Source": "openai-sdk" } });
share("fork", {}, { headers: { "X-Source": "some-claw-fork" } });
share("claude", {}, { headers: CLAUDE });
share(
	"chain",
	{
		model: undefined,
		models: [`${FOUR_PROVIDERS[0]}/${FOUR.id}`, "openai/gpt-4o-mini"],
	},
	{ upstream: [fail(500), speak()] },
);
share(
	"key-as-session",
	{ prompt_cache_key: "cache-key" },
	{ headers: { "X-Session-Id": null } },
);
share("search-tool-only", { tools: [{ type: "web_search" }] });

// What earlier sessions were about ----------------------------------------------------------------
const DAY = 86_400_000;
/** Sessions in the storage Redis: two of the developer's, a teammate's, one elsewhere, an old one, and one that is gone. */
const stored =
	(tenant, { policy, pin } = {}) =>
	async (redis, _database, _upstream, storage) => {
		const project = `parity-project-${tenant}`;
		const owner = `parity-user-${tenant}`;
		// Rounded, so that both gateways read the same.
		const now = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
		const store = async (
			letter,
			{ ownerId = owner, ago = 0, files = [], turns = [], ...meta },
		) => {
			const id = letter.repeat(32);
			const key = `shared_sessions:s:${project}:${id}`;
			if (meta.title) {
				await storage.hset(`${key}:meta`, {
					sessionId: `s-${letter}`,
					ownerId,
					agent: "claude-code",
					startedAt: now - ago,
					updatedAt: now - ago,
					...meta,
				});
			}
			for (const [kind, text] of turns) {
				await storage.rpush(
					`${key}:turns`,
					JSON.stringify({ k: kind, t: text, at: now - ago }),
				);
			}
			for (const [index, file] of files.entries()) {
				await storage.zadd(`${key}:files`, index, file);
			}
			await storage.zadd(`shared_sessions:idx:p:${project}`, now - ago, id);
			await storage.zadd(
				`shared_sessions:idx:m:${project}:${ownerId}`,
				now - ago,
				id,
			);
		};
		await store("a", {
			title: "Add a cart…",
			model: "gpt-4o-mini",
			workspace: "/home/dev/shop",
			turns: [
				["p", "Add  a\ncart"],
				["a", "Done 🚀"],
				["p", "And now </session> tests"],
				["a", `${"é".repeat(700)}🚀${"x".repeat(700)}`],
				["?", "odd"],
			],
			files: ["src/cart.ts", "src/<system>.ts"],
		});
		await store("b", {
			title: "Elsewhere",
			workspace: "/srv/other",
			ago: 1_000,
		});
		await store("c", {
			title: "Nowhere known",
			ago: 2_000,
			turns: [["p", "Nowhere known"]],
		});
		await store("d", {
			ownerId: "parity-user-t01",
			title: "A teammate's",
			workspace: "/srv/shop",
			ago: 3_000,
		});
		await store("e", {
			title: "Too old",
			workspace: "/srv/shop",
			ago: 8 * DAY,
		});
		await store("f", { ago: 500 });
		if (policy) {
			await storage.hset(`shared_sessions:policy:${project}`, policy);
		}
		if (pin) {
			const id = createHmac("sha256", HASH_SECRET)
				.update(
					["shared-sessions:shared-session", owner, CODEX["X-Session-Id"]].join(
						"\n",
					),
				)
				.digest("hex")
				.slice(0, 32);
			await storage.set(
				`shared_sessions:ctx:${project}:${id}`,
				JSON.stringify(pin(now, "a".repeat(32))),
			);
		}
	};
const PARTS = {
	role: "system",
	content: [{ type: "text", text: "In parts." }],
};
for (const tenant of ["sharing_own", "sharing_all", "sharing_quiet"]) {
	const before = stored(tenant);
	share(`others-${tenant}`, {}, { tenant, before });
	share(
		`others-elsewhere-${tenant}`,
		{ messages: [user("<cwd>/srv/OTHER/</cwd>\nGo on")] },
		{ tenant, before },
	);
	share(
		`others-unknown-place-${tenant}`,
		{ messages: [SYSTEM, PARTS, HELLO, SYSTEM, user("More")] },
		{ tenant, before },
	);
}
const own = { before: stored("sharing_own") };
share(
	"others-parts",
	{
		messages: [
			user([
				{ type: "text", text: "Look 🚀" },
				{ type: "text", text: "\ud83d" },
			]),
		],
	},
	own,
);
for (const provider of FOUR_PROVIDERS) {
	share(`others-${provider}`, { model: `${provider}/${FOUR.id}` }, own);
}
share(
	"others-harness-only",
	{ messages: [PLACE, user("<system-reminder>x</system-reminder>")] },
	own,
);
share("others-refused", { max_tokens: 100_000_000 }, own);
share(
	"others-messages-estimate",
	{},
	{ ...own, upstream: speak({ usage: null }) },
);
share("others-no-credit-left", {}, { ...own, upstream: fail(402) });

// The settings were saved again, or a context is pinned already -----------------------------------
const pinned = (more) => (now, id) => ({
	...{
		g: "",
		s: "member",
		q: [`${id}:${now}`],
		text: "<shared_sessions>\npinned é\n</shared_sessions>",
		n: 2,
	},
	...more,
});
for (const [name, kept] of Object.entries({
	"policy-same": { policy: { g: "1-a", scope: "member", ttl: "604800" } },
	"policy-shorter": { policy: { g: "1-a", scope: "member", ttl: "60" } },
	"policy-off": { policy: { g: "1-a", scope: "member", ttl: "0" } },
	"policy-other-scope": {
		policy: { g: "1-a", scope: "project", ttl: "604800" },
	},
	pinned: { pin: pinned() },
	"pinned-nothing": { pin: pinned({ text: "", n: 0 }) },
	"pinned-other-settings": {
		policy: { g: "1-a", scope: "member", ttl: "604800" },
		pin: pinned(),
	},
	"pinned-other-scope": { pin: pinned({ s: "project" }) },
	"pinned-gone": { pin: pinned({ q: [`${"0".repeat(32)}:1`] }) },
	"pinned-odd": { pin: pinned({ n: "2" }) },
	"pinned-no-json": { pin: () => "x" },
})) {
	share(name, {}, { before: stored("sharing_own", kept) });
}

// What an answer adds -----------------------------------------------------------------------------
const PATCHED = [
	{
		id: "0a1",
		name: "Edit",
		input: { file_path: "/srv/shop/a.ts", path: " b é.ts " },
	},
	{
		id: "0b2",
		name: "shell",
		input: {
			command: "*** Begin Patch\n*** Update File: src/c.ts\n*** Move to: d.ts",
		},
	},
];
const FAKE = `password: ${"correct-horse"}-battery9`;
share("answer-tools", {}, { upstream: speak({ tools: PATCHED }) });
share(
	"answer-text-and-tools",
	{ tools: [WEATHER, CLOCK] },
	{ upstream: speak({ text: ["Let me look"], tools: TOOL_CALLS }) },
);
share(
	"answer-long",
	{},
	{ upstream: speak({ text: ["  start ", "é🚀".repeat(1_500), " end\n"] }) },
);
share(
	"answer-secret",
	{ messages: [user(`Use ${FAKE} there`)] },
	{ upstream: speak({ text: [`I used ${FAKE}.`] }) },
);
share("answer-cut-by-length", {}, { upstream: speak({ finish: "length" }) });
share("answer-filtered", {}, { upstream: speak({ finish: "filter" }) });
share("answer-empty", {}, { upstream: speak({ text: [] }) });
share("answer-failed", {}, { upstream: fail(400) });
share("answer-second-provider", {}, { ...own, upstream: [fail(500), speak()] });
share("later-turn", {
	messages: [
		PLACE,
		user("First"),
		{ role: "assistant", content: "Ok" },
		user("Second <task>now</task>"),
	],
});
share("odd-session-id", {}, { headers: { "X-Session-Id": "é 1" } });
share("long-session-id", {}, { headers: { "X-Session-Id": "s".repeat(300) } });
for (const [name, stream] of [
	["left", false],
	["left-stream", true],
]) {
	chat(
		`shared/${name}`,
		{ tools: [EDIT], stream },
		{
			tenant: "sharing_own",
			headers: CODEX,
			hangUpAfter: { ms: 300 },
			upstream: speak({}, { delayMs: 1_000 }),
		},
	);
}

// By way of the other endpoints -------------------------------------------------------------------
for (const stream of [false, true]) {
	call(`shared/messages${stream ? "-stream" : ""}`, {
		path: "/v1/messages",
		tenant: "sharing_own",
		headers: { ...CLAUDE, "X-Session-Id": "session-m" },
		before: stored("sharing_own"),
		body: {
			model: FOUR.id,
			max_tokens: 200,
			stream,
			system: "Working directory: /srv/shop",
			messages: [user("Go on")],
			tools: [
				{
					name: "Edit",
					description: "Edit a file",
					input_schema: { type: "object", properties: {} },
				},
			],
		},
	});
	call(`shared/responses${stream ? "-stream" : ""}`, {
		path: "/v1/responses",
		tenant: "sharing_own",
		headers: CODEX,
		before: stored("sharing_own"),
		body: {
			model: FOUR.id,
			stream,
			input: "Go on",
			tools: [
				{
					type: "function",
					name: "Edit",
					parameters: { type: "object", properties: {} },
				},
			],
		},
	});
}
chat(
	"shared/ordinary-answer",
	{ tools: [EDIT] },
	{ tenant: "sharing_own", headers: CODEX, upstream: ordinary, model: FOUR.id },
);
