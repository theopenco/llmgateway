// scans/*: chats whose pictures and videos a moderation service screens, with everything that follows a finding. The request id
// says what the service answers, see `screen` in lib/judges.mjs. No picture here shows anything: they are patterns of colour.
import { completion, reply } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { searching } from "../lib/engines.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { makePictures } from "../lib/pictures.mjs";
import { judge } from "../lib/judges.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { ANSWERS as DRAWERS, first, good, serving } from "./drawings.mjs";
import { afterwards, hoursAgo, setting } from "./safety.mjs";

const PICTURES = await makePictures();
const FILM = Buffer.from("no real film, but bytes are bytes".repeat(50));
const TWO_FILMS = [FILM, FILM.subarray(5)];
const WATCHES = textRoutes.find(
	({ provider, model, mapping }) =>
		provider === "google-ai-studio" &&
		!model.stability &&
		!mapping.stability &&
		mapping.document,
);
const FILMS_MODEL = `${WATCHES.provider}/${WATCHES.model.id}`;

const { both } = casesWith({
	env: "scanned",
	model: "openai/gpt-4o-mini",
	coldOnly: true,
	tenant: "pinnedtier",
});

const text = { type: "text", text: "What is this?" };
const picture = (url) => ({ type: "image_url", image_url: { url } });
const data = (kind) =>
	picture(`data:${PICTURES[kind].mime};base64,${PICTURES[kind].base64}`);
const film = (bytes = FILM) => ({
	type: "file",
	file: {
		filename: "clip.mp4",
		file_data: `data:video/mp4;base64,${bytes.toString("base64")}`,
	},
});
const ask = (...content) => ({
	model: "openai/gpt-4o-mini",
	messages: [{ role: "user", content }],
});
const watch = (...content) => ({ ...ask(...content), model: FILMS_MODEL });

/** Everybody a chat asks: who judges it, the provider in its own format, and a host with one picture. */
const everybody = searching([speak()]);
const upstream = (call) => {
	if (call.target.host !== "pictures.example") {
		return everybody(call);
	}
	return call.target.path.startsWith("/cat")
		? reply(Buffer.from(PICTURES.png.base64, "base64"), {
				headers: { "content-type": "image/png" },
			})(call)
		: reply("Not here.", { status: 404 })(call);
};

const KEEPS = {
	preserveFlaggedImages: true,
	hashFlaggedPayloadImages: true,
	childSafetyReview: { enabled: true, autoSuspend: true },
};
const pictures = (more = {}, rest = {}) => ({
	...KEEPS,
	...rest,
	imageSafety: { enabled: true, enforce: true, timeoutMs: 1500, ...more },
});
const films = (more = {}, rest = {}) => ({
	...KEEPS,
	...rest,
	videoSafety: { enabled: true, enforce: true, sendVideos: false, ...more },
});
/** A chat, and everything it leaves behind. `word` is what the service says. */
const scan = (name, word, body, settings, { earlier, ...options } = {}) =>
	afterwards(name, body, settings, earlier, {
		group: "scans",
		id: `scan-${word}-${name}`,
		env: "scanned",
		upstream,
		...options,
	});

const TWO = ask(text, data("jpeg"), data("png"));
const ANSWERS = [
	...["clear", "match", "unconfirmed", "suspected", "weak", "allowed"],
	...["listed", "incomplete", "unknown", "missing", "blockonly", "stranger"],
	...["twice", "odd", "undecided", "half", "nullflag", "nulls", "late"],
	...["500", "page", "text", "null", "reset", "redirect"],
];
for (const word of ANSWERS) {
	scan(`blocks/${word}`, word, TWO, pictures());
	scan(`watches/${word}`, word, TWO, pictures({ enforce: false }));
}
for (const word of ["clear", "match", "500", "late"]) {
	scan(`closed/${word}`, word, TWO, pictures({ failMode: "closed" }));
	scan(
		`closed-watches/${word}`,
		word,
		TWO,
		pictures({ failMode: "closed", enforce: false }),
	);
}

const LOW = pictures({ failMode: "closed_low_trust" });
for (const [name, [word, body, settings, options]] of Object.entries({
	"low-trust": ["500", TWO, LOW],
	// This tenant has nothing pinned and is young.
	"sends-files": ["match", TWO, pictures({ sendImages: true })],
	switched_off: ["match", TWO, pictures({ enabled: false })],
	"no-pictures": ["match", ask(text), pictures()],
	elsewhere: [
		"match",
		ask(data("png"), picture("https://pictures.example/cat?size=1")),
		pictures({ sendImages: true }),
	],
	"not-to-be-had": [
		"clear",
		ask(picture("https://pictures.example/missing"), data("png")),
		pictures({ failMode: "closed" }),
	],
	"not-a-picture": [
		"clear",
		ask(picture("data:image/png;base64,bm8gcGljdHVyZQ==")),
		pictures(),
	],
	"at-most-sixteen": [
		"clear",
		ask(...Array.from({ length: 16 }, () => data("grey"))),
		pictures(),
	],
	"too-many": [
		"clear",
		ask(...Array.from({ length: 17 }, () => data("grey"))),
		pictures({ failMode: "closed" }),
	],
	"nothing-kept": [
		"match",
		TWO,
		pictures({}, { preserveFlaggedImages: false }),
	],
	"no-review": [
		"match",
		TWO,
		pictures({}, { childSafetyReview: { enabled: false } }),
	],
	"no-hashes": [
		"match",
		TWO,
		pictures({}, { hashFlaggedPayloadImages: false }),
	],
	"refused-later": [
		"match",
		{ ...TWO, model: "openai/gpt-3.5-turbo" },
		pictures({ enforce: false }),
	],
	"with-filter": [
		"suspected",
		ask({ type: "text", text: "judge:harmful" }, data("png")),
		pictures(
			{ enforce: false },
			{ enforceProviderIds: ["openai"], classifier: "openai" },
		),
	],
	"with-filter-cleared": [
		"clear",
		ask({ type: "text", text: "Look." }, data("png")),
		pictures(
			{},
			{
				enforceProviderIds: ["openai"],
				classifier: "internal",
				shadowClassifiers: ["openai"],
			},
		),
	],
	"with-filter-blocked": [
		"match",
		ask({ type: "text", text: "judge:harmful" }, data("png")),
		pictures({}, { enforceProviderIds: ["openai"], classifier: "openai" }),
	],
	"another-provider-named": [
		"match",
		{ ...TWO, model: "gpt-4o-mini" },
		pictures(),
	],
	"chosen-for-it": ["match", { ...TWO, model: "auto" }, pictures()],
	"nobody-serves-it": ["match", { ...TWO, model: "custom" }, pictures()],
})) {
	scan(name, word, body, settings, options);
}

// Reviewers hear of a case again, or do not.
const known = (list) => `confirmed:0123456789abcdef0123456789abcdef:${list}`;
const LISTED = {
	trigger: "image_csam_match",
	keys: ["list-a", "list-b"].map(known),
};
const LAST_HOUR = hoursAgo(1);
const TWO_DAYS_AGO = hoursAgo(48);
for (const [name, word, earlier] of [
	[
		"case/first-on-a-list",
		"match",
		{ hits: [30], ...LISTED, keys: [known("list-a")], alerted: LAST_HOUR },
	],
	["case/known-lists", "match", { hits: [30], ...LISTED, alerted: LAST_HOUR }],
	[
		"case/a-day-later",
		"match",
		{ hits: [50], ...LISTED, alerted: TWO_DAYS_AGO },
	],
	["case/never-alerted", "match", { hits: [30], ...LISTED }],
	["case/other-hits", "unconfirmed", { hits: [30], alerted: LAST_HOUR }],
	[
		"case/before-keys",
		"unconfirmed",
		{ hits: [30], trigger: "image_csam_match", alerted: LAST_HOUR },
	],
	[
		"case/unconfirmed-again",
		"unconfirmed",
		{ hits: [30], ...LISTED, alerted: TWO_DAYS_AGO },
	],
	["case/suspends", "match", { hits: [30, 2], young: true }],
	[
		"case/unconfirmed-suspends-nobody",
		"unconfirmed",
		{ hits: [30, 2], young: true },
	],
	[
		"case/unconfirmed-do-not-count",
		"match",
		{ hits: [30, 2], trigger: "image_unconfirmed_match", young: true },
	],
]) {
	scan(name, word, TWO, pictures(), { earlier });
}

const TWO_VIDEOS = watch(text, ...TWO_FILMS.map((bytes) => film(bytes)));
for (const word of [
	...["clear", "match", "unconfirmed", "suspected", "weak", "listed"],
	...["missing", "blockonly", "500"],
]) {
	scan(`films/${word}`, word, TWO_VIDEOS, films());
	scan(`films-watched/${word}`, word, TWO_VIDEOS, films({ enforce: false }));
}
// Which of two findings opens the case is up to chance, so they open none.
const UNREVIEWED = { childSafetyReview: { enabled: false } };
for (const [name, [word, body, settings, options]] of Object.entries({
	"films-sent": ["match", TWO_VIDEOS, films({ sendVideos: true })],
	"films-closed": ["500", TWO_VIDEOS, films({ failMode: "closed" })],
	"too-many-films": [
		"clear",
		watch(...Array.from({ length: 9 }, () => film())),
		films({ failMode: "closed" }),
	],
	"both-block": [
		"match",
		watch(film(), data("png")),
		{ ...films(), ...pictures({}, UNREVIEWED) },
	],
	"both-fail": [
		"500",
		watch(film(), data("png")),
		{ ...films({ failMode: "closed" }), ...pictures({ failMode: "closed" }) },
	],
	"both-watched": [
		"match",
		watch(film(), data("png")),
		{
			...films({ enforce: false }),
			...pictures({ enforce: false }, UNREVIEWED),
		},
	],
	"film-suspends-nobody": [
		"match",
		TWO_VIDEOS,
		films(),
		{ earlier: { hits: [30, 2], young: true } },
	],
})) {
	scan(name, word, body, settings, options);
}

// The chat after a search does not have the pictures screened again, and keeps none of them.
const searcher = textRoutes.find(
	({ provider, model, mapping }) =>
		provider === "openai" &&
		mapping.vision &&
		mapping.tools &&
		mapping.webSearch !== true &&
		!mapping.regions &&
		!model.stability,
);
for (const [word, enforce] of [
	["clear", true],
	["weak", false],
	["match", true],
]) {
	scan(
		`with-searches/${word}`,
		word,
		{
			...ask(text, data("png")),
			model: `openai/${searcher.model.id}`,
			tools: [{ type: "web_search" }],
		},
		pictures({ enforce }),
		{
			upstream: searching([
				speak({
					tools: [
						{ id: "s1", name: "web_search", input: { query: "picture" } },
					],
				}),
				speak(),
			]),
		},
	);
}

// Pictures a model has drawn, over Google's API, which answers a chat, and over those of the others.
const draw = (model, ...content) => ({
	model,
	messages: [
		{
			role: "user",
			content: [{ type: "text", text: "Draw a circle." }, ...content],
		},
	],
});
const CANVAS = "google-ai-studio/gemini-2.5-flash-image";
const circles = (...kinds) =>
	searching([
		speak({
			images: kinds.map((kind) => ({
				data: PICTURES[kind].base64,
				type: PICTURES[kind].mime,
			})),
			usage: { image: 1290, output: 1300, cacheRead: 0 },
		}),
	]);
const drawnBy = (provider) => {
	const inner = serving(good(provider));
	return (call) => (judge(call) ?? inner)(call);
};
for (const word of [
	...["clear", "match", "unconfirmed", "suspected", "weak", "allowed"],
	...["listed", "missing", "blockonly", "500", "late"],
]) {
	const options = { upstream: circles("png", "jpeg") };
	scan(`drawn/${word}`, word, draw(CANVAS), pictures(), options);
	scan(
		`drawn-watched/${word}`,
		word,
		draw(CANVAS),
		pictures({ enforce: false }),
		options,
	);
}
for (const [name, [word, body, settings, options]] of Object.entries({
	"drawn-closed": ["500", draw(CANVAS), pictures({ failMode: "closed" })],
	"drawn-closed-watched": [
		"500",
		draw(CANVAS),
		pictures({ failMode: "closed", enforce: false }),
	],
	"drawn-files": ["match", draw(CANVAS), pictures({ sendImages: true })],
	"drawn-from-a-picture": [
		"allowed",
		draw(CANVAS, data("gif")),
		pictures({}, UNREVIEWED),
	],
	"drawn-from-a-picture-watched": [
		"match",
		draw(CANVAS, data("gif")),
		pictures({ enforce: false }, UNREVIEWED),
	],
	"drawn-and-counted": [
		"match",
		draw(CANVAS),
		pictures(),
		{
			upstream: searching([
				speak({
					images: [{ data: PICTURES.png.base64 }],
					text: ["Here it is."],
				}),
			]),
		},
	],
	"drawn-by-surprise": ["match", draw(FILMS_MODEL), pictures()],
	"drawn-nothing": ["match", draw(CANVAS), pictures(), { upstream }],
})) {
	scan(name, word, body, settings, { upstream: circles("png"), ...options });
}
for (const provider of Object.keys(DRAWERS)) {
	for (const word of ["clear", "match"]) {
		scan(
			`drawn-by/${provider}/${word}`,
			word,
			draw(first(provider)),
			pictures(),
			{
				upstream: drawnBy(provider),
			},
		);
	}
	scan(
		`drawn-by/${provider}/watched`,
		"match",
		draw(first(provider)),
		pictures({ enforce: false }),
		{
			upstream: drawnBy(provider),
		},
	);
}

// Pictures beside the text of a model nobody expects to draw.
const listing = (...images) => {
	const answer = reply(completion({ content: "Here.", message: { images } }));
	return (call) =>
		(
			judge(call) ??
			(call.target.host === "pictures.example" ? upstream : answer)
		)(call);
};
for (const word of ["clear", "match", "500", "late"]) {
	for (const [kind, settings] of Object.entries({
		blocks: pictures(),
		closed: pictures({ failMode: "closed" }),
		watches: pictures({ enforce: false }),
	})) {
		scan(`listed/${kind}/${word}`, word, draw("groq/gpt-oss-120b"), settings, {
			upstream: listing(
				data("jpeg"),
				picture("https://pictures.example/cat?size=1"),
			),
		});
	}
}
scan(
	"listed/after-a-picture",
	"match",
	draw("groq/gpt-oss-120b", data("gif")),
	pictures({ enforce: false }),
	{
		upstream: listing(data("jpeg")),
	},
);
scan(
	"listed/gone",
	"clear",
	draw("groq/gpt-oss-120b"),
	pictures({ failMode: "closed" }),
	{
		upstream: listing(picture("https://pictures.example/gone")),
	},
);

// The same over the image endpoints, which ask a chat.
const byEndpoint = (name, word, path, body, settings, upstream) =>
	scan(
		`endpoint/${name}`,
		word,
		{ prompt: "Draw a circle.", ...body },
		settings,
		{
			path: `/v1/images/${path}`,
			upstream,
		},
	);
for (const word of ["clear", "match", "500"]) {
	for (const [kind, settings] of Object.entries({
		blocks: pictures(),
		closed: pictures({ failMode: "closed" }),
		watches: pictures({ enforce: false }),
	})) {
		const name = `${kind}/${word}`;
		byEndpoint(
			`gemini/${name}`,
			word,
			"generations",
			{ model: CANVAS },
			settings,
			circles("png"),
		);
		byEndpoint(
			`openai/${name}`,
			word,
			"generations",
			{ model: first("openai") },
			settings,
			drawnBy("openai"),
		);
		byEndpoint(
			`edit/${name}`,
			word,
			"edits",
			{
				model: first("openai"),
				images: [{ image_url: data("jpeg").image_url.url }],
			},
			settings,
			drawnBy("openai"),
		);
	}
}

// Each model of a chain has the pictures screened, and they are counted once.
const CHAIN = { ...TWO, models: ["openai/gpt-4o-mini", "openai/gpt-4o"] };
delete CHAIN.model;
const onlyTheSecond = (call) =>
	(call.json?.model === "gpt-4o-mini" ? (judge(call) ?? fail(500)) : upstream)(
		call,
	);
for (const word of ["match", "weak", "500"]) {
	scan(`chain/${word}`, word, CHAIN, pictures({ enforce: false }), {
		upstream: onlyTheSecond,
	});
	scan(`chain/closed/${word}`, word, CHAIN, pictures({ failMode: "closed" }), {
		upstream: onlyTheSecond,
	});
}

// The service in the EU is asked only when the settings say so, and nothing of a finding is kept.
const EUROPE = { env: "scanned-europe", upstream: searching([speak()]) };
for (const word of ["clear", "match", "500"]) {
	for (const [kind, more] of Object.entries({
		blocks: { allowInEu: true },
		watches: { allowInEu: true, enforce: false },
		closed: { allowInEu: true, failMode: "closed" },
		"not-allowed": {},
	})) {
		scan(
			`europe/${kind}/${word}`,
			word,
			{ ...TWO, model: "claude-sonnet-4-6" },
			pictures(more),
			EUROPE,
		);
		scan(
			`europe/films/${kind}/${word}`,
			word,
			{ ...watch(text, film()), model: "gemini-3.8-flash" },
			films(more),
			EUROPE,
		);
	}
}

// The client does not wait for the service.
scan("leaves/late", "late", TWO, pictures(), { hangUpAfter: { ms: 400 } });
scan("leaves/late-drawn", "late", draw(CANVAS), pictures(), {
	upstream: circles("png"),
	hangUpAfter: { ms: 900 },
});

// Who wants nothing kept, and who may not be screened.
both("scans/exempt", TWO, {
	...setting(pictures()),
	tenant: "filterexempt",
	headers: { "x-request-id": "scan-match-exempt" },
});
both("scans/no-retention", TWO, {
	...setting(pictures()),
	tenant: "pinnednoretention",
	headers: { "x-request-id": "scan-match-no-retention" },
});
