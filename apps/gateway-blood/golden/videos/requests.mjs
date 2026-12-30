// The schema of POST /v1/videos, written to src/videos_schema.blood, and what it says to bodies of every kind.

import { writeFileSync } from "node:fs";

import { privates, sizes } from "../../scripts/export/videos.mjs";
import { exportSchemas } from "../zod/export.mjs";

const schema = privates.createVideoRequestSchema;
writeFileSync(
	new URL("../../src/videos_schema.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.videos_schema",
		by: "golden/videos/requests.mjs",
		schemas: { BODY: schema },
		functions: {
			https: (source) => source.includes("^https:\\/\\/"),
			"no zero": (source) => source.includes("seconds !== 0"),
			// Its complaints are gateway.videos_request's own work: they need the catalogue.
			together: (source) => source.includes("payload.addIssue"),
		},
	}),
);

/** The same choices in every run. */
let state = 31;
const next = () => (state = (state * 48271) % 2147483647);
const pick = (list) => list[next() % list.length];

const preview = "kling-v4-5-preview";
const link = "https://a.example/x";
const fields = {
	model: [
		"veo-3.1-generate-preview",
		preview,
		`atlascloud/${preview}`,
		"x",
		"",
		5,
		null,
	],
	prompt: ["a cat", "", "\ud83d", 5, null],
	size: ["1280x720", "1x1", "", "toString", 5],
	callback_url: [
		link,
		"nonsense",
		` ${link}`,
		"x".repeat(8193),
		`https://a.example/${"y".repeat(8175)}`,
		null,
	],
	callback_secret: ["s", "", "s".repeat(8193)],
	input_reference: [
		"x",
		{ image_url: "x" },
		["x", { image_url: "y" }],
		[],
		[5],
		{},
		5,
		Array(31).fill("x"),
		Array(30).fill("x"),
	],
	last_frame: ["x", { image_url: "x", more: 1 }, {}, 5],
	image: ["x", "", { image_url: "" }, { image_url: 5 }, null],
	seconds: [
		5,
		-1,
		0,
		-2,
		1.5,
		"5",
		1e300,
		9007199254740991,
		9007199254740993,
		null,
	],
	draft: [true, false, "yes"],
	draft_id: ["v1", "", 5],
	audio: [true, false, 1],
	reasoning_effort: ["low", "high", "medium", null],
	seed: [0, -1, -2, 2147483647, 2147483648, 1.5, "1"],
	n: [1, 2, 0, 1.5, "1"],
	reference_images: [
		["x"],
		[],
		[{ image_url: "x" }, 5],
		"x",
		Array(31).fill("x"),
	],
	reference_videos: [
		[link],
		[{ video_url: "HTTPS://b.example" }],
		["http://a.example"],
		["x"],
		[],
		[{}],
		[{ video_url: "http://b" }],
		Array(11).fill(link),
		link,
	],
	reference_audios: [
		[link],
		[{ audio_url: link }],
		[{ audio_url: "ftp://x" }],
		[5],
		[],
		Array(11).fill(link),
	],
	video: [link, { video_url: link }, "http://a.example", "x", {}, 5],
	video_task: ["edit", "extend", "cut", null],
	safety_identifier: [
		"u1",
		null,
		"x".repeat(129),
		"\ud83d\ude00".repeat(128),
		5,
	],
	user: ["u2", 5, null, {}],
	unknown: [1],
};
const right = { model: "x", prompt: "a cat", seconds: 5 };
const bodies = [
	undefined,
	null,
	5,
	"text",
	[],
	{},
	right,
	{ model: preview },
	{ draft_id: "v1" },
	{ draft_id: "v1", model: preview, size: "1920x1080" },
];
for (const [key, values] of Object.entries(fields)) {
	for (const value of values) {
		bodies.push({ ...right, [key]: value });
	}
}
const names = Object.keys(fields);
/** The first values of a field are right ones. */
const good = (key) => pick(fields[key].slice(0, 2));
for (let i = 0; i < 500; i++) {
	const body =
		next() % 4 ? { ...right, model: pick(fields.model.slice(0, 4)) } : {};
	for (let n = next() % 6; n > 0; n--) {
		const key = pick(names);
		body[key] = next() % 5 ? good(key) : pick(fields[key]);
	}
	if (next() % 5 === 0) {
		delete body.prompt;
	}
	bodies.push(body);
}
const cases = bodies.map((body) => {
	const { success, data, error } = schema.safeParse(body);
	return {
		body: JSON.stringify(body) ?? null,
		...(success
			? {
					data: JSON.stringify(data),
					mode: privates.getVideoInputMode(data),
					images: privates.getVideoInputImageCount(
						privates.getVideoInputMode(data),
						data.image,
						data.last_frame,
						privates.getVideoReferenceImageInputs(data),
					),
					videos: privates.getVideoReferenceVideoInputs(data).length,
					audios: privates.getVideoReferenceAudioInputs(data).length,
				}
			: {
					message: `Invalid request parameters: ${error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(", ")}`,
				}),
	};
});
// Long lists are told apart by their lengths alone.
writeFileSync(
	`${process.env.TESTDATA}/videos-requests.json`,
	`${JSON.stringify({ sizes: sizes.map(({ size }) => size), cases: cases.slice(1) })}\n`,
);
process.stdout.write(
	`videos-requests: ${cases.length} bodies, ${cases.filter(({ data }) => data).length} taken\n`,
);
process.exit(0);
