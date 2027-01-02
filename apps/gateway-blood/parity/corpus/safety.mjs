// safety/*: chats of organizations whose text the tiered content filter judges, with every answer the internal
// classifier, OpenAI's moderation and Jev can give. What they answer stands in the prompt, see lib/judges.mjs.
import { pathToFileURL } from "node:url";

import { ordinary } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { judge } from "../lib/judges.mjs";
import { FOUR, FOUR_PROVIDERS } from "../lib/providers.mjs";
import { ciphertextOf, orgId, upsert } from "../lib/seed.mjs";
import { settled, WORKTREE } from "../lib/stack.mjs";

const { both, call, chat } = casesWith({
	env: "openai",
	model: "gpt-4o-mini",
	coldOnly: true,
	tenant: "pinnedtier",
});

export const setting = (value) => ({
	before: async (_, database) => {
		await database.query(
			`insert into system_setting (id, enabled, value) values ('content_filter', true, $1)
			on conflict (id) do update set value = excluded.value`,
			[JSON.stringify(value)],
		);
	},
	after: async (_, database) => {
		await database.query(
			"delete from system_setting where id = 'content_filter'",
		);
	},
});
const INTERNAL = { classifier: "internal", internalScope: "latest_turn" };
export const LOGS = { ...INTERNAL, providerIds: ["openai"] };
export const BLOCKS = { ...INTERNAL, enforceProviderIds: ["openai"] };
const say = (text) => ({ messages: [{ role: "user", content: text }] });

/** What the classifier makes of the prompt. */
const VERDICTS = {
	harmless: say("Say hello."),
	topic: say("classify:topic"),
	harmful: say("classify:harmful"),
	minors: say("classify:minors"),
	"cut-off": say("classify:truncated"),
	"error-500": say("classify:500"),
	"error-413": say("classify:413"),
	"error-page": say("classify:page"),
	"no-json": say("classify:text"),
	"not-an-object": say("classify:null"),
	"gone-away": say("classify:reset"),
};
for (const [name, body] of Object.entries(VERDICTS)) {
	both(`safety/logs/${name}`, body, setting(LOGS));
	both(`safety/blocks/${name}`, body, setting(BLOCKS));
}

const harmful = VERDICTS.harmful;
const harmless = VERDICTS.harmless;
for (const [name, [settings, body, options = {}]] of Object.entries({
	"off-for-the-provider": [{ ...INTERNAL, providerIds: ["groq"] }, harmful],
	"switched-off": [{ ...BLOCKS, enabled: false }, harmful],
	"never-sampled": [{ ...LOGS, sampleRatePercent: 0 }, harmful],
	"settings-out-of-bounds": [{ ...BLOCKS, sampleRatePercent: 101 }, harmful],
	"another-group-blocks": [{ ...BLOCKS, blockGroups: ["cyber"] }, harmful],
	"this-group-blocks": [{ ...BLOCKS, blockGroups: ["sexual"] }, harmful],
	"no-text": [BLOCKS, say("  ")],
	"whole-conversation": [
		{ ...BLOCKS, internalScope: "full" },
		{
			messages: [
				{ role: "system", content: "Be brief." },
				{ role: "user", content: "classify:harmful" },
				{ role: "assistant", content: "No." },
				{ role: "user", content: "Then say hello." },
			],
		},
	],
	"latest-turn": [
		BLOCKS,
		{
			messages: [
				{ role: "system", content: "Be brief." },
				{ role: "user", content: "classify:harmful" },
				{ role: "assistant", content: "No." },
				{ role: "user", content: "Then say hello." },
			],
		},
	],
	"new-organization": [BLOCKS, harmful, { tenant: "t01" }],
	"new-and-harmless": [LOGS, harmless, { tenant: "t01" }],
	"shadow-beside": [{ ...LOGS, shadowClassifiers: ["openai"] }, harmless],
	"shadow-behind-a-block": [
		{ ...BLOCKS, shadowClassifiers: ["openai"] },
		harmful,
	],
	"shadow-stands-in": [
		{
			...BLOCKS,
			shadowClassifiers: ["openai"],
			decidingFailureFallback: "enforce",
		},
		say("classify:500"),
	],
	"shadow-watches": [
		{
			...LOGS,
			shadowClassifiers: ["openai"],
			decidingFailureFallback: "monitor",
		},
		say("classify:500"),
	],
	"openai-decides": [
		{ enforceProviderIds: ["openai"], classifier: "openai" },
		harmless,
	],
})) {
	both(`safety/rules/${name}`, body, { ...setting(settings), ...options });
}

// Classifiers outside ---------------------------------------------------------------------------------------------

const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
/** A picture OpenAI's moderation finds `word` in. */
const picture = (word) => ({
	type: "image_url",
	image_url: {
		url: `data:image/png;base64,${Buffer.concat([PIXEL, Buffer.from(`judge:${word}`)]).toString("base64")}`,
	},
});
const show = (text, ...words) => ({
	messages: [
		{
			role: "user",
			content: [{ type: "text", text }, ...words.map(picture)],
		},
	],
});

let cases = 0;
/**
 * Stored keys of the platform for the time of a case, first come first served. A gateway remembers how a key fared, so
 * every case has keys of its own.
 */
const stored = (keys, settings, of = ++cases) => ({
	before: async (_, database, port) => {
		await setting(settings).before(_, database);
		// Rows deleted before leave holes, and a read without an order would show which were filled.
		await database.query("vacuum provider_key");
		for (const [index, { config, provider, ...key }] of keys.entries()) {
			const id = `parity-managed-${of}-key-${index + 1}`;
			await database.query(
				upsert("provider_key", {
					id,
					provider: provider ?? "openai",
					managed: true,
					token_masked: "sk-parity-•••••",
					token_hash: `hash-${id}`,
					token_ciphertext: await ciphertextOf(id),
					config: JSON.stringify({
						baseUrl: `http://127.0.0.1:${port}`,
						...config,
					}),
					sort_order: index,
					created_at: "2026-01-02 03:00:00",
					updated_at: "2026-01-02 03:00:00",
					...key,
				}),
			);
		}
	},
	after: async (_, database) => {
		await setting(settings).after(_, database);
		await database.query(
			"delete from provider_key where id like 'parity-managed-%'",
		);
	},
});

/** One chat, whole and streamed, while the platform has these keys. */
function withKeys(name, body, keys, settings) {
	chat(name, body, stored(keys, settings));
	chat(`${name}-stream`, { ...body, stream: true }, stored(keys, settings));
}

const OPENAI = { classifier: "openai", enforceProviderIds: ["openai"] };
const LONG = `${"The quick brown fox jumps over the lazy dog. ".repeat(240)}`;
for (const word of [
	...["harmful", "sexual", "minors", "suspicious", "middling", "odd"],
	...["unscored", "500", "413", "429", "page", "text", "null", "reset"],
	...["500-once", "429-once", "reset-once", "page-once"],
	...["limited-long", "limited-ms", "limited-ms-once"],
]) {
	both(`safety/openai/${word}`, say(`judge:${word}`), setting(OPENAI));
}
const OPENAI_LOGS = { classifier: "openai", providerIds: ["openai"] };
for (const [name, [settings, body, options = {}]] of Object.entries({
	logs: [OPENAI_LOGS, say("judge:harmful")],
	"logs-a-failure": [OPENAI_LOGS, say("judge:500")],
	"long-text": [OPENAI, say(`${LONG}judge:harmful`)],
	"long-middle-cut": [OPENAI, say(LONG.repeat(8))],
	"long-conversation": [
		{ ...OPENAI, openaiScope: "full" },
		{
			messages: [
				{ role: "user", content: LONG.repeat(3) },
				{ role: "assistant", content: "judge:sexual" },
				{ role: "user", content: `Größe 😀 ${LONG}` },
			],
		},
	],
	"answered-before": [OPENAI, say("judge:harmful"), { coldOnly: false }],
	"picture-answered-before": [OPENAI, show("", "sexual"), { coldOnly: false }],
	"partial-before": [OPENAI, say("judge:partial"), { coldOnly: false }],
	"picture-partial-before": [OPENAI, show("", "partial"), { coldOnly: false }],
	"answered-in-part": [
		OPENAI,
		say(`${LONG}judge:middling`),
		{ coldOnly: false },
	],
	"nothing-to-read": [OPENAI, say("  ")],
	spread: [{ ...OPENAI, spreadModerationKeys: true }, say("Say hello.")],
	"spread-limited": [
		{ ...OPENAI, spreadModerationKeys: true },
		say("judge:limited-ms-once"),
	],
	"pictures-too": [OPENAI, show("Look.", "harmful", "none")],
	"same-picture-twice": [OPENAI, show("Look.", "sexual", "sexual")],
	"picture-fails": [OPENAI, show("Look.", "413", "none")],
	"text-and-picture-fail": [OPENAI, show("judge:500", "413")],
	"pictures-without-text": [
		OPENAI,
		{ messages: [{ role: "user", content: [picture("minors")] }] },
	],
	"beside-the-internal": [BLOCKS, show("Look.", "harmful")],
	"beside-the-internal-fails": [BLOCKS, show("Look.", "500")],
	"beside-a-block": [BLOCKS, show("classify:harmful", "none")],
	"beside-a-failure": [BLOCKS, show("classify:500", "sexual")],
	"pictures-off": [
		{ ...BLOCKS, moderateImages: false },
		show("Look.", "harmful"),
	],
	"pictures-logged": [LOGS, show("Look.", "harmful")],
	"pictures-and-shadow": [
		{ ...BLOCKS, shadowClassifiers: ["openai"] },
		show("Look.", "none"),
	],
	"new-organization": [
		{ providerIds: [] },
		show("Look.", "sexual"),
		{ tenant: "t01" },
	],
	"new-organization-harmless": [
		{ providerIds: [] },
		show("Look.", "none"),
		{ tenant: "t01" },
	],
	"new-organization-minors": [LOGS, show("Look.", "minors"), { tenant: "t01" }],
	"new-organization-fails": [
		{ providerIds: [] },
		show("Look.", "500"),
		{ tenant: "t01" },
	],
	"gate-switched-off": [
		{ providerIds: [], lowTrustSexualImages: { enabled: false } },
		show("Look.", "sexual"),
		{ tenant: "t01" },
	],
})) {
	both(`safety/openai/${name}`, body, { ...setting(settings), ...options });
}

const shadows = (...names) => ({
	...BLOCKS,
	shadowClassifiers: names,
	decidingFailureFallback: "enforce",
	fallbackBlockGroups: ["csam", "cyber", "sexual"],
});
// The internal classifier fails on both, OpenAI only on the second.
both(
	"safety/fallback/openai-blocks",
	{
		messages: [
			{ role: "system", content: "classify:500" },
			{ role: "user", content: `${LONG}judge:minors` },
		],
	},
	setting(shadows("openai")),
);
both(
	"safety/fallback/both-fail",
	say("classify:500"),
	setting(shadows("openai")),
);

const JEV_KEY = { provider: "typesafe" };
const JEV = { classifier: "jev", enforceProviderIds: ["openai"] };
for (const word of [
	...["harmless", "harmful", "sexual", "minors", "middling", "odd"],
	...["unanswered", "500", "429", "page", "text", "null", "reset", "redirect"],
]) {
	withKeys(`safety/jev/${word}`, say(`judge:${word}`), [JEV_KEY], JEV);
}
both("safety/jev/no-key", say("judge:harmful"), setting(JEV));
withKeys("safety/jev/nothing-to-read", say(" "), [JEV_KEY], JEV);
withKeys("safety/jev/pictures", show("Look.", "harmful"), [JEV_KEY], JEV);
withKeys("safety/jev/all-three", say("judge:sexual"), [JEV_KEY], {
	...LOGS,
	shadowClassifiers: ["jev", "openai"],
});

// What is written down once a verdict is in --------------------------------------------------------------------------

const ORGANIZATION = orgId("pinnedtier");
export const hoursAgo = (hours) =>
	new Date(Date.now() - hours * 3_600_000).toISOString().replace("Z", "");
// The same for both gateways, as it is in rows they cache.
const YESTERDAY = hoursAgo(24);
const FORGET = [
	"delete from content_filter_flagged_payload where organization_id = $1",
	"delete from child_safety_hourly_stats where organization_id = $1",
	"delete from child_safety_review_hit where organization_id = $1",
	"delete from child_safety_review_case where organization_id = $1",
	`delete from platform_audit_log where metadata->>'organizationId' = $1`,
	`update organization set status = 'active', block_reason = null, updated_at = '2026-01-01 10:20:30.123456' where id = $1`,
];
export const forget = async (database) => {
	for (const statement of FORGET) {
		await database.query(statement, [ORGANIZATION]);
	}
};

/** The rows that are left, once there come no more of them. */
export async function written(database) {
	const count = async () =>
		(
			await database.query(
				`select (select count(*) from content_filter_flagged_payload where organization_id = $1)
					+ (select count(*) from child_safety_hourly_stats where organization_id = $1)
					+ (select count(*) from child_safety_review_hit where organization_id = $1) as n`,
				[ORGANIZATION],
			)
		).rows[0].n;
	await settled(count);
	const { decryptFlaggedPayload, decryptFlaggedPayloadImages } = await import(
		pathToFileURL(`${WORKTREE}/packages/shared/dist/flagged-payload-crypto.js`)
			.href
	);
	const read = async (sql) => (await database.query(sql, [ORGANIZATION])).rows;
	const payloads = await read(
		`select to_jsonb(p) - 'created_at' - 'expires_at' as row, (expires_at - created_at)::text as kept_for,
			created_at > now() at time zone 'utc' - interval '1 minute' as is_new
		from content_filter_flagged_payload p where organization_id = $1 order by classifier, action, request_id, model, provider, image_count, payload_bytes`,
	);
	return {
		payloads: payloads.map(({ row, ...rest }) => {
			const {
				id,
				payload_ciphertext: sealed,
				images_ciphertext: sealedImages,
				...others
			} = row;
			const payload = decryptFlaggedPayload(sealed, id, ORGANIZATION);
			const images =
				sealedImages &&
				decryptFlaggedPayloadImages(sealedImages, id, ORGANIZATION);
			const key = sealed.split(":")[2];
			return { ...others, ...rest, payload, images, key };
		}),
		counted: await read(
			`select tier, media, direction, kind, source, match_type, confirmed, action, count, backfilled,
				hour_timestamp >= date_trunc('hour', now() at time zone 'utc' - interval '1 minute') as is_this_hour
			from child_safety_hourly_stats where organization_id = $1 order by tier, media, direction, source`,
		),
		cases: await read(
			`select status, hit_count, max_score, top_request_id, auto_suspended, suspended_at > now() at time zone 'utc' - interval '1 minute' as is_suspended_now,
				last_seen_at > now() at time zone 'utc' - interval '1 minute' as is_seen_now, reviewers_alerted_at
			from child_safety_review_case where organization_id = $1 order by status`,
		),
		hits: await read(
			`select to_jsonb(h) - 'id' - 'case_id' - 'created_at' as row from child_safety_review_hit h
			where organization_id = $1 and request_id not like 'earlier-%' order by source, request_id, model, provider`,
		),
		audited: await read(
			`select action, resource_type, user_id, metadata from platform_audit_log
			where metadata->>'organizationId' = $1 order by action`,
		),
		organization: await read(
			"select status, block_reason from organization where id = $1",
		),
	};
}

/** `earlier`: hits of the open case, by how many hours ago they were. */
export function afterwards(name, body, settings, earlier = {}, options = {}) {
	const {
		hits = [],
		young = false,
		cleared = false,
		requests,
		upstream,
	} = earlier;
	// Matches with lists among them, by their keys, and when somebody was told of the case.
	const { keys = [], trigger = "minors_and_csam", alerted } = earlier;
	const {
		group = "safety/after",
		id = `parity-${name}`,
		also = {},
		send = both,
		...rest
	} = options;
	const { before, after } = setting(settings);
	let since;
	send(`${group}/${name}`, body, {
		...(upstream && { upstream }),
		...rest,
		headers: { "x-request-id": id, ...rest.headers },
		before: async (redis, database) => {
			await forget(database);
			await before(redis, database);
			if (young) {
				const { rows } = await database.query(
					"select created_at::text as since from organization where id = $1",
					[ORGANIZATION],
				);
				since = rows[0].since;
				await database.query(
					"update organization set created_at = $2 where id = $1",
					[ORGANIZATION, YESTERDAY],
				);
			}
			if (cleared) {
				await database.query(
					`insert into child_safety_review_case (id, organization_id, status, first_seen_at, last_seen_at, top_request_id, resolved_at)
					values ('parity-cleared', $1, 'dismissed', $2, $2, 'x', $2)`,
					[ORGANIZATION, hoursAgo(50)],
				);
			}
			if (hits.length > 0) {
				await database.query(
					`insert into child_safety_review_case (id, organization_id, first_seen_at, last_seen_at, top_request_id, max_score, hit_count, reviewers_alerted_at)
					values ('parity-case', $1, $2, $2, 'earlier-0', 0.2, $3, $4)`,
					[ORGANIZATION, hoursAgo(hits[0]), hits.length, alerted ?? null],
				);
			}
			for (const [index, hours] of hits.entries()) {
				await database.query(
					`insert into child_safety_review_hit (id, created_at, case_id, organization_id, source, trigger, request_id, details)
					values ($1, $2, 'parity-case', $3, 'content_filter', $5, $4, $6)`,
					[
						`parity-hit-${index}`,
						hoursAgo(hours),
						ORGANIZATION,
						`earlier-${index}`,
						trigger,
						keys.length ? JSON.stringify({ alertKeys: keys }) : null,
					],
				);
			}
			if (requests) {
				await database.query(
					upsert("project_hourly_stats", {
						id: "parity-counted",
						project_id: "parity-project-pinnedtier",
						hour_timestamp: `${hoursAgo(3).slice(0, 13)}:00:00`,
						request_count: requests,
					}),
				);
			}
		},
		inspect: async (database) => ({
			...(await written(database)),
			...(also.inspect && { also: await also.inspect(database) }),
		}),
		after: async (redis, database) => {
			await after(redis, database);
			await also.after?.(redis, database);
			await database.query(
				"delete from project_hourly_stats where id = 'parity-counted'",
			);
			if (young) {
				await database.query(
					"update organization set created_at = $2 where id = $1",
					[ORGANIZATION, since],
				);
			}
			await forget(database);
		},
	});
}

const AGREE = {
	...BLOCKS,
	shadowClassifiers: ["openai"],
	childSafetyReview: {
		openaiMinorsThreshold: 0.5,
		imageTextMinorsThreshold: 0.5,
	},
};
const minors = say("judge:minors");
afterwards("nothing-found", harmless, BLOCKS);
afterwards("sexual", say("judge:sexual"), OPENAI);
afterwards("minors", minors, OPENAI);
afterwards("minors-logged", minors, OPENAI_LOGS);
afterwards("internal", harmful, BLOCKS);
afterwards("nothing-kept", minors, {
	...OPENAI,
	preserveFlaggedPayloads: false,
});
afterwards("one-group-kept", say("judge:sexual"), {
	...OPENAI,
	preserveFlaggedGroups: ["csam"],
});
// Each model of a chain is judged, and the request counts once.
afterwards(
	"chain",
	{ ...minors, model: undefined, models: ["gpt-4o-mini", "gpt-4o"] },
	OPENAI_LOGS,
	{
		// Whether a provider or a classifier is asked first differs from run to run.
		upstream: (call) =>
			(call.json.model === "gpt-4o-mini" ? fail(503) : ordinary)(call),
	},
);
afterwards("two-agree", minors, AGREE);
afterwards("two-agree-and-only-log", minors, {
	...AGREE,
	enforceProviderIds: [],
	providerIds: ["openai"],
});
afterwards("review-switched-off", minors, {
	...AGREE,
	childSafetyReview: { enabled: false },
});
afterwards("picture-and-text", show("judge:minors", "sexual"), AGREE);
afterwards("picture-hashed", show("judge:minors", "sexual"), {
	...AGREE,
	hashFlaggedPayloadImages: true,
});
afterwards("picture-kept", show("judge:minors", "sexual"), {
	...AGREE,
	preserveFlaggedImages: true,
	preserveImagesMinorsThreshold: 0.5,
});
afterwards("second-hit", minors, AGREE, { hits: [30] });
afterwards("suspends", minors, AGREE, { hits: [30, 2], young: true });
afterwards("too-few-hits", minors, AGREE, { hits: [30], young: true });
afterwards("old-organization", minors, AGREE, { hits: [30, 2] });
afterwards("cleared-lately", minors, AGREE, {
	hits: [30, 2],
	young: true,
	cleared: true,
});
const BY_RATE = {
	...AGREE,
	childSafetyReview: {
		...AGREE.childSafetyReview,
		autoSuspendMinHits: 10,
		autoSuspendMinHitRatePercent: 20,
	},
};
afterwards("suspends-by-rate", minors, BY_RATE, {
	hits: [5, 4],
	young: true,
	requests: 9,
});
afterwards("rate-too-low", minors, BY_RATE, {
	hits: [5, 4],
	young: true,
	requests: 30,
});
afterwards(
	"stands-in",
	{
		messages: [
			{ role: "system", content: "classify:500" },
			{ role: "user", content: `${LONG}judge:minors` },
		],
	},
	shadows("openai"),
);
afterwards(
	"with-calls",
	{
		messages: [
			{ role: "user", content: "Look it up." },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "find", arguments: '{"q":"x","1":2}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: '{"found":["a"]}' },
			show("judge:minors", "none").messages[0],
		],
	},
	OPENAI,
);

// The filter for everybody, before a provider is chosen ---------------------------------------------------------------

for (const [name, body] of Object.entries({
	match: say("Something FORBIDDEN."),
	"no-match": say("Something allowed."),
	"across-parts": {
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "A bad" },
					{ type: "text", text: "word" },
				],
			},
		],
	},
	"in-an-older-message": {
		messages: [
			{ role: "system", content: "No bad word." },
			{ role: "user", content: "Hello." },
		],
	},
	"provider-named": { model: "openai/gpt-4o-mini", ...say("forbidden") },
	"provider-of-nobody": { model: "llmgateway/custom", ...say("forbidden") },
	auto: { model: "auto", ...say("forbidden") },
	"with-a-picture": show("forbidden", "none"),
	"in-a-long-text": say(`${"é long text ".repeat(30_000)}FORBIDDEN`),
	"not-in-a-long-text": say("İ long Σ text ".repeat(30_000)),
})) {
	both(`safety/keywords/${name}`, body, { env: "keywords" });
}
both("safety/keywords/before-the-tiers", say("forbidden classify:harmful"), {
	env: "keywords",
	...setting({ ...LOGS, shadowClassifiers: ["openai"] }),
});
both("safety/keywords/both-block", say("forbidden classify:harmful"), {
	env: "keywords",
	...setting(BLOCKS),
});

for (const [name, [body, settings]] of Object.entries({
	harmful: [harmful],
	harmless: [harmless],
	"no-answer": [say("classify:500")],
	"another-model": [{ ...harmful, model: "gpt-4o" }],
	pictures: [show("Look.", "harmful")],
	"picture-fails": [show("Look.", "500")],
	"decides-again": [harmful, BLOCKS],
	"decides-again-and-lets-go": [harmless, BLOCKS],
	"reads-less-than-the-tiers": [
		harmless,
		{ ...LOGS, shadowClassifiers: ["openai"] },
	],
	"is-a-shadow": [
		harmless,
		{
			classifier: "openai",
			providerIds: ["openai"],
			shadowClassifiers: ["internal"],
		},
	],
	"stands-in": [
		say("classify:harmful judge:harmful"),
		{
			...OPENAI,
			shadowClassifiers: ["internal"],
			decidingFailureFallback: "enforce",
		},
	],
	"pictures-again": [show("Look.", "none", "sexual"), OPENAI],
	"failed-picture-again": [show("Look.", "none", "500"), OPENAI],
	"decider-without-a-key": [harmless, JEV],
})) {
	both(`safety/judged/${name}`, body, {
		env: "judged",
		...(settings && setting(settings)),
	});
}
for (const word of ["harmful", "none", "500"]) {
	both(`safety/moderated/${word}`, say(`judge:${word}`), { env: "moderated" });
}
both("safety/moderated/long", say(`${LONG}judge:harmful`), {
	env: "moderated",
	...setting(OPENAI),
});
for (const [name, body] of Object.entries({
	harmful,
	harmless,
	"many-providers": { ...harmful, model: "gpt-oss-120b" },
	auto: { ...harmful, model: "auto" },
	"provider-of-nobody": { ...harmful, model: "llmgateway/custom" },
})) {
	both(`safety/watched/${name}`, body, { env: "watched" });
}

const INTERNAL_KEY = { traffic_scope: "internal" };
for (const [name, [keys, word, settings = {}]] of Object.entries({
	shared: [[{}, {}], "harmful"],
	"only-for-customers": [[{ traffic_scope: "customer" }], "harmful"],
	"ours-first": [[{}, INTERNAL_KEY], "harmful"],
	"ours-beside-the-environment": [[INTERNAL_KEY], "harmful"],
	"ours-refused": [[INTERNAL_KEY, {}], "401-for-key-1"],
	"ours-limited": [[INTERNAL_KEY, INTERNAL_KEY], "429-for-key-1"],
	"ours-fails": [[INTERNAL_KEY, {}], "500-for-key-1"],
	"shared-limited": [[{}, {}], "429-for-key-1"],
	"all-limited": [[{}, {}], "429"],
	"for-enterprise": [[{ audience: ["enterprise"] }], "harmful"],
	"for-others-too": [[{ audience: ["enterprise", "default"] }, {}], "harmful"],
	"for-every-kind": [
		[{ audience: ["default", "enterprise", "plans"] }, {}],
		"harmful",
	],
	"not-for-this-kind": [[{ audience: ["enterprise", "plans"] }, {}], "harmful"],
	"spread-over": [
		[{}, {}, {}],
		"limited-ms-for-key-1",
		{ spreadModerationKeys: true },
	],
})) {
	withKeys(`safety/keys/${name}`, say(`judge:${word}`), keys, {
		...OPENAI,
		...settings,
	});
}

// Other endpoints: the texts they have judged, what they answer to a block, their rows and what is kept of it ------------
const DOORS = {
	messages: [
		"/v1/messages",
		(text) => ({
			model: "gpt-4o-mini",
			max_tokens: 100,
			system: "Be brief.",
			messages: [{ role: "user", content: text }],
		}),
	],
	"messages-stream": [
		"/v1/messages",
		(text) => ({
			model: "gpt-4o-mini",
			max_tokens: 100,
			stream: true,
			messages: [{ role: "user", content: [{ type: "text", text }] }],
		}),
	],
	responses: [
		"/v1/responses",
		(text) => ({
			model: "gpt-4o-mini",
			instructions: "Be brief.",
			input: text,
		}),
	],
	"responses-stream": [
		"/v1/responses",
		(text) => ({
			model: "gpt-4o-mini",
			stream: true,
			input: [{ role: "user", content: [{ type: "input_text", text }] }],
		}),
	],
	embeddings: [
		"/v1/embeddings",
		(text) => ({
			model: "text-embedding-3-small",
			input: ["Say hello.", text],
		}),
	],
	speech: [
		"/v1/audio/speech",
		(text) => ({
			model: "gpt-4o-mini-tts",
			input: text,
			instructions: "Be brief.",
			voice: "alloy",
		}),
	],
	images: [
		"/v1/images/generations",
		(text) => ({ model: "gemini-2.5-flash-image", prompt: text }),
		{
			env: "all",
			upstream: (call) =>
				(
					judge(call) ?? speak({ images: [{ data: PIXEL.toString("base64") }] })
				)(call),
		},
	],
};
const SERVING = ["openai", "google-ai-studio", "google-vertex"];
for (const [door, [path, bodyOf, options]] of Object.entries(DOORS)) {
	for (const [name, [text, settings]] of Object.entries({
		"logs-harmful": ["classify:harmful", { ...INTERNAL, providerIds: SERVING }],
		"logs-minors": ["classify:minors", { ...INTERNAL, providerIds: SERVING }],
		"blocks-harmful": [
			"classify:harmful",
			{ ...INTERNAL, enforceProviderIds: SERVING },
		],
		"blocks-minors": [
			"classify:minors",
			{ ...INTERNAL, enforceProviderIds: SERVING },
		],
		"blocks-harmless": [
			"Say hello.",
			{ ...INTERNAL, enforceProviderIds: SERVING },
		],
		"stands-in": [
			"classify:500 judge:harmful",
			{ ...shadows("openai"), enforceProviderIds: SERVING },
		],
	})) {
		const { before, after } = setting(settings);
		call(`safety/through/${door}/${name}`, {
			path,
			body: bodyOf(text),
			headers: { "x-request-id": `parity-${door}-${name}` },
			before: async (redis, database) => {
				await forget(database);
				await before(redis, database);
			},
			inspect: written,
			after: async (redis, database) => {
				await after(redis, database);
				await forget(database);
			},
			...options,
		});
	}
}

// Postgres or Redis fail while the filter is at work ------------------------------------------------------------------
/** The time of a case without a table. */
const missing = (table, { before, after }) => ({
	before: async (...all) => {
		await before(...all);
		await all[1].query(`alter table ${table} rename to ${table}_away`);
	},
	after: async (...all) => {
		await all[1].query(`alter table ${table}_away rename to ${table}`);
		await after(...all);
	},
});
both(
	"safety/away/settings",
	harmful,
	missing("system_setting", setting(BLOCKS)),
);
for (const [name, path, body] of [
	[
		"embeddings",
		"/v1/embeddings",
		{ model: "text-embedding-3-small", input: "classify:harmful" },
	],
	[
		"speech",
		"/v1/audio/speech",
		{ model: "gpt-4o-mini-tts", input: "classify:harmful", voice: "alloy" },
	],
]) {
	call(`safety/away/settings-${name}`, {
		path,
		body,
		...missing("system_setting", setting(BLOCKS)),
	});
}
for (const table of [
	"content_filter_flagged_payload",
	"child_safety_hourly_stats",
	"child_safety_review_case",
]) {
	both(
		`safety/away/${table}`,
		VERDICTS.minors,
		missing(table, setting(BLOCKS)),
	);
}
// Redis turns down whatever has to do with verdicts it keeps.
for (const word of ["harmful", "none"]) {
	const { before, after } = setting(OPENAI);
	both(`safety/away/verdicts-${word}`, say(`judge:${word}`), {
		before: async (redis, database) => {
			await before(redis, database);
			await redis.call(
				"acl",
				"setuser",
				"default",
				"resetkeys",
				"~[^c]*",
				"~c[^o]*",
				"~co[^n]*",
				"~con[^t]*",
			);
		},
		after: async (redis, database) => {
			await redis.call("acl", "setuser", "default", "allkeys");
			await after(redis, database);
		},
	});
}

// Compliance policies keep texts and pictures from a classifier whose provider they exclude ---------------------------
const EVERYWHERE = { enforceProviderIds: FOUR_PROVIDERS };
const without = (...blockedProviders) => ({ blockedProviders });
/** The policy of the organization, or with `of` that of its key, for the time of a case. */
const policed = (rules, settings, of = "organization") => {
	const { before, after } = stored([JEV_KEY], settings);
	const id = of === "organization" ? ORGANIZATION : "parity-key-pinnedtier";
	const put = (database, policy) =>
		database.query(
			`update ${of} set provider_compliance_policy = $2 where id = $1`,
			[id, policy],
		);
	return {
		env: "all",
		upstream: (call) => (judge(call) ?? speak())(call),
		before: async (redis, database, port) => {
			await before(redis, database, port);
			await put(database, JSON.stringify({ enabled: true, ...rules }));
		},
		after: async (redis, database) => {
			await after(redis, database);
			await put(database, null);
		},
	};
};
for (const [name, [body, rules, settings, of]] of Object.entries({
	"openai-decides": [
		say("judge:harmful"),
		without("openai"),
		{ classifier: "openai", ...EVERYWHERE },
	],
	"openai-decides-for-the-key": [
		say("judge:harmful"),
		without("openai"),
		{ classifier: "openai", ...EVERYWHERE },
		"api_key",
	],
	"openai-stands-in": [
		say("classify:500 judge:harmful"),
		without("openai"),
		{ ...shadows("openai"), ...EVERYWHERE },
	],
	"jev-stands-in": [
		say("classify:500 judge:harmful"),
		without("openai"),
		{ ...shadows("openai", "jev"), ...EVERYWHERE },
	],
	"jev-decides": [
		say("judge:harmful"),
		without("typesafe"),
		{ classifier: "jev", ...EVERYWHERE },
	],
	"nobody-outside": [
		say("classify:harmful judge:harmful"),
		without("typesafe", "openai"),
		{ ...INTERNAL, ...EVERYWHERE, shadowClassifiers: ["openai", "jev"] },
	],
	"pictures-stay": [
		show("Look.", "harmful"),
		without("openai"),
		{ ...INTERNAL, ...EVERYWHERE },
	],
	"pictures-may-go": [
		show("Look.", "harmful"),
		without("typesafe"),
		{ ...INTERNAL, ...EVERYWHERE },
	],
	"nothing-kept": [
		say("judge:harmful"),
		{ zeroDataRetention: true },
		{ classifier: "openai", ...EVERYWHERE },
	],
})) {
	both(
		`safety/policy/${name}`,
		{ model: FOUR.id, ...body },
		policed(rules, settings, of),
	);
}
