// Who can pay on the desk, as the compiled TypeScript decides it: credits and what is said without any, the holds of end
// users' wallets, and `usage` of a billed answer. For src/purse_tests.blood.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const root = new URL("../../../../", import.meta.url);
const file = (path) => new URL(`apps/gateway/dist/${path}.js`, root);
const load = async (path) => await import(new URL(path, root).href);
const gateway = async (path) => await import(file(path).href);

const { getAvailableCredits, buildDevPlanCreditLimitError } = await gateway(
	"chat/tools/resolve-provider-context",
);
const { reserveScopeSpend, releaseSpendHold } = await gateway(
	"lib/spend-reservation",
);
const { withUsageCost } = await gateway("lib/usage-cost");
const { redisClient } = await load("packages/cache/dist/index.js");
const actions = await load("packages/actions/dist/index.js");
const require = createRequire(new URL("apps/gateway/package.json", root));
const { Decimal } = require("decimal.js");
const { HTTPException } = require("hono/http-exception");

/** A function a module keeps for itself, with what it needs from around it. */
function privately(path, name, scope) {
	const source = readFileSync(file(path), "utf8");
	const start = source.search(new RegExp(`^(async )?function ${name}\\(`, "m"));
	const end = source.indexOf("\n}\n", start) + 3;
	return new Function(
		...Object.keys(scope),
		`${source.slice(start, end)}\nreturn ${name};`,
	)(...Object.values(scope));
}

const NOW = 1_798_065_577_276;
Date.now = () => NOW;

let state = 0x2b992ddf;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

// Credits

const GATES = [
	["DevFirst", "embeddings/embeddings", "assertCreditsAvailableForEmbedding"],
	["DevFirst", "ocr/ocr", "assertCreditsAvailableForOcr"],
	[
		"DevFirst",
		"transcriptions/transcriptions",
		"assertCreditsAvailableForTranscription",
	],
	["DevOnly", "rerank/rerank", "assertCreditsAvailableForRerank"],
	["DevOnly", "search/search", "assertCreditsAvailableForSearch"],
	["ChatFirst", "speech/speech", "assertCreditsAvailable"],
	["Hinted", "moderations/moderations", "assertCreditsAvailableForModeration"],
	["Plain", "decisions/handle-decision-request", "assertCreditsAvailable"],
].map(([gate, path, name]) => [
	gate,
	path.split("/")[0],
	privately(path, name, {
		assertSpendLimit: async () => {},
		getAvailableCredits,
		buildDevPlanCreditLimitError,
		HTTPException,
		Decimal,
	}),
]);

const organizations = [];
for (const devPlan of ["none", "pro"]) {
	for (const chatPlan of ["none", "plus"]) {
		for (let i = 0; i < 14; i++) {
			organizations.push({
				id: "org",
				credits: pick([
					"0",
					"0",
					"0",
					"12.345",
					"-3.5",
					"0.000001",
					"1005.005",
				]),
				devPlan,
				devPlanPaygEnabled: random() < 0.4,
				devPlanCreditsLimit: pick(["0", "80", "80.5"]),
				devPlanCreditsUsed: pick(["0", "80", "80.500001", "12.25"]),
				devPlanExpiresAt: pick([
					null,
					new Date(NOW),
					new Date("2027-01-01T00:00:00.000Z"),
				]),
				chatPlan,
				chatPlanCreditsLimit: pick(["0", "20"]),
				chatPlanCreditsUsed: pick(["0", "20", "21.5"]),
				chatPlanExpiresAt: pick([null, new Date("2026-11-09T23:59:59.999Z")]),
			});
		}
	}
}
const credits = [];
for (const organization of organizations) {
	const said = {};
	for (const [gate, endpoint, assertCredits] of GATES) {
		for (const hybrid of [false, true]) {
			const none = hybrid
				? "No API key set for provider and organization has insufficient credits"
				: `Organization ${organization.id} has insufficient credits`;
			const prefix = hybrid ? "No API key set for provider. " : "";
			const plan = (renewalDate) =>
				`${prefix}Dev Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`;
			let outcome = "";
			try {
				await (endpoint === "moderations"
					? assertCredits({}, organization, none, prefix)
					: assertCredits({}, organization, {}, none, plan));
			} catch (error) {
				outcome = `${error.status} ${error.message}`;
			}
			const key = `${gate} ${hybrid}`;
			if (key in said && said[key] !== outcome) {
				throw new Error(`${endpoint} differs from others with its gate`);
			}
			said[key] = outcome;
		}
	}
	const left = getAvailableCredits(organization);
	credits.push({
		organization: {
			...organization,
			devPlanExpiresAt: organization.devPlanExpiresAt?.getTime(),
			chatPlanExpiresAt: organization.chatPlanExpiresAt?.getTime(),
		},
		left: [
			left.regularCredits,
			left.devPlanCreditsRemaining,
			left.chatPlanCreditsRemaining,
			left.totalAvailableCredits,
		],
		said: Object.entries(said),
	});
}

// Wallets

/** Lua without its indentation, blank lines and comments. */
const lua = (script) =>
	script
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("--"))
		.join("\n");
const owner = { walletId: "w1", organizationId: "o1" };
const updatedAt = new Date("2026-12-01T10:20:30.456Z");
const changes = [
	{},
	{ end: ["a", 'b"c'] },
	{ wallet: { balance: "12.3456785", updatedAt }, end: ["log:1"] },
	{ hold: { field: "log:x", usd: 0.0000014999, keepMs: 600_000, partOf: "f" } },
	{
		hold: {
			field: "log:x",
			usd: 0.0000005,
			keepMs: 600_000,
			partOf: undefined,
		},
	},
	{ hold: { field: "video:v", usd: 1.25 } },
	{
		wallet: { balance: "0", updatedAt: "2026-12-01T10:20:30.456Z" },
		hold: { field: "video:v", usd: 3, keepMs: 7_200_000 },
	},
].map((change) => {
	const [script, count, ...rest] = actions.walletHoldArgs(owner, change);
	return {
		change: {
			...change,
			wallet: change.wallet && {
				balance: change.wallet.balance,
				version: actions.walletVersion(change.wallet),
			},
			usd: change.hold?.usd,
		},
		command: ["eval", lua(script), String(count), ...rest],
	};
});

const reservations = [];
for (const [estimateUsd, balance, enforce, again] of [
	[0.0123456, "5", true, false],
	[1e-9, "0.0000015", false, false],
	[2.5, "-1", true, true],
]) {
	let sent;
	redisClient.eval = async (...args) => {
		sent = args;
		return [1, 0, 0, 0, 0, 1, 1_234_567];
	};
	redisClient.pipeline = () => ({ eval() {}, hdel() {}, exec: async () => [] });
	const scope = { releases: [], closed: false };
	const run = async () =>
		await reserveScopeSpend(
			scope,
			{ dailyCapUsd: 50, monthlyCapUsd: 200.5 },
			{
				...{ org: { id: "o1", kind: "default", plan: "free" }, enforce },
				...{ estimateUsd, wallet: { id: "w1", balance, updatedAt } },
			},
		);
	let result = await run();
	if (again) {
		result = await run();
	}
	releaseSpendHold(scope.spendHold);
	const [script, count, ...rest] = sent;
	reservations.push({
		...{ estimateUsd, balance, enforce, again },
		field: scope.spendHold.field,
		version: updatedAt.getTime(),
		shortfall: result.shortfallUsd,
		command: ["eval", lua(script), String(count), ...rest],
	});
}

class Timeout extends Error {}
const again = new Error("again");
let holds;
const scope = {
	Decimal,
	HOLD_TIMEOUT_MS: 250,
	HOLDS_POLL_MS: 25,
	MICROS_PER_USD: 1_000_000,
	SpendHoldTimeoutError: Timeout,
	isWalletVideoHold: actions.isWalletVideoHold,
	walletVersion: actions.walletVersion,
	logger: { error() {} },
	readWalletHolds: async () => ({ ...holds }),
	sleep: async () => {
		throw again;
	},
};
scope.roundUsd = privately("lib/spend-reservation", "roundUsd", scope);
scope.sumWalletHolds = privately(
	"lib/spend-reservation",
	"sumWalletHolds",
	scope,
);
const getWalletLeftUsd = privately(
	"lib/spend-reservation",
	"getWalletLeftUsd",
	scope,
);
const lefts = [];
for (let i = 0; i < 120; i++) {
	const version = NOW - 5000;
	holds = Object.fromEntries(
		[
			["a", `${pick([0, 500_000, 1_234_567])}|${NOW + pick([-1, 60_000])}`],
			["video:1", `${pick([250_000, 3_000_000])}|${NOW + 60_000}`],
			["log:9", `1|${NOW}`],
			[
				"balance",
				pick([
					"",
					`${pick([0, 1_000_000, 4_000_001])}|${NOW + pick([-5, 100_000])}|${version + pick([-100, 0, 100])}`,
				]),
			],
		].filter(() => random() < 0.8),
	);
	const wallet =
		random() < 0.1
			? undefined
			: {
					balance: pick(["0", "1", "4.0000005", "2.123456789"]),
					updatedAt: new Date(version),
				};
	const needed = pick([0, 0.5, 1, 3.75]);
	const leftMs = pick([250, 49, 50]);
	let left;
	try {
		left = (
			await getWalletLeftUsd("w1", wallet, new Decimal(needed), { leftMs })
		).toFixed();
	} catch (error) {
		if (error !== again) {
			throw error;
		}
		left = "again";
	}
	const held = async (videos) =>
		(
			await scope.sumWalletHolds(Promise.resolve({ ...holds }), { videos })
		).heldUsd.toFixed();
	lefts.push({
		holds: Object.entries(holds),
		wallet: wallet && { balance: wallet.balance, version },
		...{ needed, leftMs, left },
		held: [await held(true), await held(false)],
	});
}

// Answers

const usages = [
	[{ id: 1 }, 0.5, { input_cost: 0.25, request_cost: 0.25 }, {}],
	[
		{ usage: { prompt_tokens: 3, cost: 9 }, x: 1 },
		1e-7,
		{ input_cost: 1e-7 },
		{ units: 2 },
	],
	[{ usage: [1], y: null }, 0, {}, { prompt_tokens: null }],
	[{ usage: "none" }, 0, { total_cost: 4 }, {}],
].map(([body, cost, details, quantities]) => ({
	...{ body, cost, details: Object.entries(details), quantities },
	answer: JSON.stringify(withUsageCost(body, cost, details, quantities)),
}));

writeFileSync(
	`${process.env.TESTDATA}/services-purse.json`,
	`${JSON.stringify({ now: NOW, credits, changes, reservations, lefts, usages })}\n`,
);
process.exit(0);
