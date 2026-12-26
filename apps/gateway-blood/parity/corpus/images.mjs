// images/*: chats with the models that answer with images, over both of Google's hosts, and the slot of the
// organization's image budget such a chat takes.
import { casesWith, fill, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { fail, failInside, sayNothing, speak } from "../lib/formats.mjs";
import { orgId } from "../lib/seed.mjs";

// The hosted service sends the prompts of new organizations, and of those that spent little, to a
// moderation. An admin has vouched for this one, so its images are plain.
const { chat, both } = casesWith({
	env: "all",
	coldOnly: true,
	tenant: "pinnedtier",
});

const HOSTS = { google: "google-ai-studio", vertex: "google-vertex" };
const MODELS = [
	"gemini-3-pro-image",
	"gemini-2.5-flash-image",
	"gemini-3.1-flash-lite-image",
	"gemini-3.1-flash-image",
	"gemini-nano-banana-3",
];
/** Served by both hosts and by nobody else. */
const SHARED = "gemini-2.5-flash-image";

const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** Base64 of so many characters that no two lines of are alike. */
const picture = (length) =>
	Array.from({ length: Math.ceil(length / 11) }, (_, i) =>
		(i * 2654435761).toString(36).padStart(11, "A").slice(-11),
	)
		.join("")
		.slice(0, length);
const counted = { image: 1290, output: 1300, cacheRead: 0 };
const drawn = (options = {}, delivery) =>
	speak({ images: [{ data: PIXEL }], usage: counted, ...options }, delivery);

for (const [host, provider] of Object.entries(HOSTS)) {
	for (const id of MODELS) {
		both(
			`images/${host}/${id}`,
			{ model: `${provider}/${id}` },
			{ upstream: drawn() },
		);
	}
	const model = `${provider}/gemini-3-pro-image`;
	/** How an answer with images can look. */
	const answers = {
		alone: drawn({ text: [] }),
		several: drawn({
			images: [
				{ data: PIXEL },
				{ data: "/9j/4AAQ", type: "image/jpeg" },
				{ data: "UklGRg==", type: "image/webp" },
			],
			usage: { ...counted, image: 3870, output: 3880 },
		}),
		"with-a-draft": drawn({
			reasoning: ["Thinking of a circle."],
			images: [{ data: "AAAA", isDraft: true }, { data: PIXEL }],
		}),
		uncounted: drawn({ usage: null }),
		"counted-without-details": drawn({
			usage: { output: 1300, cacheRead: 0 },
		}),
		cached: drawn({ usage: { ...counted, cacheRead: 2048 } }),
		"no-image": speak(),
		filtered: speak({ text: [], usage: { output: 0 }, finish: "filter" }),
		"nothing-said": sayNothing(),
		"cut-by-length": drawn({ finish: "length" }),
		large: drawn({ images: [{ data: picture(300_000) }] }, { size: 7919 }),
		"error-500": fail(500, "Internal error encountered."),
		"error-429": fail(429, "Resource has been exhausted."),
		"error-400": fail(400, "The image could not be generated."),
		"error-in-200": failInside(500, "Internal error encountered."),
	};
	for (const [name, upstream] of Object.entries(answers)) {
		both(`images/${host}/${name}`, { model }, { upstream });
	}
	const streams = {
		"cut-in-an-image": drawn(
			{ images: [{ data: picture(5000) }] },
			{ cutAfter: 3000 },
		),
		"cut-after-an-image": drawn(
			{ images: [{ data: picture(5000) }, { data: picture(5000) }] },
			{ cutAfter: 7000 },
		),
		"error-after-an-image": drawn(
			{},
			{ breakWith: { after: 2, status: 503, message: "overloaded" } },
		),
		"odd-pieces": drawn({}, { size: 61 }),
	};
	for (const [name, upstream] of Object.entries(streams)) {
		chat(
			`images/${host}/${name}-stream`,
			{ model, stream: true },
			{ upstream },
		);
	}
	const parameters = {
		sampling: { temperature: 0.4, top_p: 0.9, max_tokens: 2000 },
		"stop-and-seed": { stop: ["END"], seed: 7 },
		conversation: {
			messages: [
				SYSTEM,
				{ role: "user", content: "Draw a circle." },
				{ role: "assistant", content: "Here it is." },
				{ role: "user", content: [{ type: "text", text: "Now a square." }] },
			],
		},
		json: { response_format: { type: "json_object" } },
	};
	for (const [name, body] of Object.entries(parameters)) {
		chat(
			`images/${host}/${name}`,
			{ model, stream: true, ...body },
			{ upstream: drawn() },
		);
	}
	both(
		`images/${host}/thinking`,
		{
			model: `${provider}/gemini-3.1-flash-lite-image`,
			reasoning_effort: "high",
		},
		{ upstream: drawn({ reasoning: ["Let me see."] }) },
	);
	// A model that cannot call tools: refused, after the slot was taken.
	chat(`images/${host}/tools-refused`, { model, tools: [WEATHER] });
}

// Who pays, and who serves it ------------------------------------------------------------------

both(
	"images/unpinned",
	{ model: SHARED },
	{ upstream: drawn(), coldOnly: false },
);
// As large as they get, in the pieces a socket hands over.
both(
	"images/huge",
	{ model: SHARED },
	{
		upstream: drawn(
			{ images: [{ data: picture(2_700_000) }, { data: PIXEL }] },
			{ size: 65_536 },
		),
	},
);
// A third host has this one too, and only TypeScript calls that for images. It is not chosen here.
both("images/any-host", { model: "gemini-3-pro-image" }, { upstream: drawn() });
both(
	"images/session",
	{ model: SHARED },
	{ upstream: drawn(), headers: { "x-session-id": "drawing" }, warmUp: 1 },
);
both("images/retried", { model: SHARED }, { upstream: [fail(500), drawn()] });
both(
	"images/retried-after-an-error-in-200",
	{ model: SHARED },
	{ upstream: [failInside(503), drawn()] },
);
both("images/retried-in-vain", { model: SHARED }, { upstream: fail(500) });
both("images/without-credits", { model: SHARED }, { tenant: "nocredits" });
chat(
	"images/hang-up",
	{ model: SHARED },
	{ upstream: drawn({}, { delayMs: 800 }), hangUpAfter: { ms: 300 } },
);
chat(
	"images/hang-up-stream",
	{ model: SHARED, stream: true },
	{
		upstream: drawn({}, { size: 600, gapMs: 150 }),
		hangUpAfter: { events: 2 },
	},
);

/** A year-old organization that has spent this many dollars. */
const spending = (tenant, dollars) => ({
	tenant,
	before: async (_, database) => {
		await database.query(
			`insert into project_hourly_stats (id, project_id, hour_timestamp, credits_cost)
			values ($1, $2, '2026-03-01 10:00:00', $3)
			on conflict (id) do update set credits_cost = excluded.credits_cost`,
			["parity-images-spent", `parity-project-${tenant}`, dollars],
		);
	},
	after: async (_, database) => {
		await database.query(
			"delete from project_hourly_stats where id = 'parity-images-spent'",
		);
	},
});
both(
	"images/trusted-by-spend",
	{ model: SHARED },
	{ upstream: drawn(), ...spending("t04", 250) },
);

// The filter's settings, and what is asked beside the picture ------------------------------------

const setting = (value) => ({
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
const asked = {
	"to-a-new-organization": [{}, { tenant: "t01" }],
	"to-one-that-spent-little": [{}, { tenant: "t04" }],
	"with-a-size": [{ image_config: { image_size: "2K", aspect_ratio: "16:9" } }],
	"from-an-image": [
		{
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Make it blue." },
						{
							type: "image_url",
							image_url: { url: `data:image/png;base64,${PIXEL}` },
						},
					],
				},
			],
		},
	],
	"hashed-for-later": [{}, setting({ storeImageHashes: true })],
	"screened-if-there-were-a-classifier": [
		{},
		setting({ imageSafety: { enabled: true } }),
	],
};
both(
	"images/trusted-by-setting",
	{ model: SHARED },
	{
		upstream: drawn(),
		tenant: "t01",
		...setting({ lowTrustSexualImages: { enabled: false } }),
	},
);
for (const [name, [body, options = {}]] of Object.entries(asked)) {
	both(
		`images/asked/${name}`,
		{ model: SHARED, ...body },
		{ upstream: drawn(), ...options },
	);
}

// The image budget -----------------------------------------------------------------------------

const slots = (tenant) => `rate_limit:org_inflight_images:${orgId(tenant)}`;
/** The first tier has one slot, the pinned one two. */
for (const [name, held, expect] of [
	["raised-by-the-tier", 1, 200],
	["full", 2, 429],
]) {
	both(
		`images/slots/${name}`,
		{ model: SHARED },
		{
			upstream: drawn(),
			before: fill(slots("pinnedtier"), held, 5000),
			leavesHeld: true,
			expect,
		},
	);
}
chat(
	"images/slots/stale",
	{ model: SHARED },
	{
		upstream: drawn(),
		before: fill(slots("pinnedtier"), 2, 3_600_000),
	},
);
