// media/*: chats with pictures and videos whose hashes are kept (`image_hash_record`).
import { makePictures } from "../lib/pictures.mjs";
import { casesWith } from "../lib/cases.mjs";
import { searching } from "../lib/engines.mjs";
import { speak } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";
import { settled, sleep } from "../lib/stack.mjs";
import { setting } from "./safety.mjs";

const TENANT = "pinnedtier";
const ORGANIZATION = orgId(TENANT);
const { both } = casesWith({
	env: "openai",
	model: "gpt-4o-mini",
	coldOnly: true,
	tenant: TENANT,
});
const PICTURES = await makePictures();

/** The rows of the organization, once no more come. */
export async function hashed(database, wanted) {
	const read = async () =>
		(
			await database.query(
				`select to_jsonb(r) - 'id' - 'created_at' - 'request_id' as row, length(id) as id
				from image_hash_record r where organization_id = $1 order by media, image_index, mime_type`,
				[ORGANIZATION],
			)
		).rows;
	// TypeScript writes them two seconds after the first.
	for (
		let waited = 0;
		waited < 60 && (await read()).length < wanted;
		waited++
	) {
		await sleep(100);
	}
	await settled(async () => (await read()).length);
	const rows = await read();
	if (rows.length !== wanted) {
		const { rows: found } = await database.query(
			"select request_id, media, image_index, mime_type, created_at, now()::text as now from image_hash_record where organization_id = $1",
			[ORGANIZATION],
		);
		throw new Error(
			`${rows.length} rows of hashes, not ${wanted}: ${JSON.stringify(found)}`,
		);
	}
	return rows;
}

export const forgetHashes = async (database) =>
	await database.query(
		"delete from image_hash_record where organization_id = $1",
		[ORGANIZATION],
	);

function hashes(name, content, settings, options = {}) {
	const wanted = setting(settings);
	both(
		`media/hashes/${name}`,
		{ messages: [{ role: "user", content }], ...options.body },
		{
			...wanted,
			...options.with,
			inspect: async (database) =>
				await hashed(
					database,
					content.filter(({ type }) =>
						type === "file"
							? settings.storeVideoHashes
							: type === "image_url" && settings.storeImageHashes,
					).length * (options.times ?? 1),
				),
			// Other cases of this tenant leave some behind.
			before: async (redis, database) => {
				await forgetHashes(database);
				await wanted.before(redis, database);
			},
			after: async (redis, database) => {
				await wanted.after(redis, database);
				await forgetHashes(database);
			},
		},
	);
}

const picture = (url) => ({ type: "image_url", image_url: { url } });
const data = (kind, mime = PICTURES[kind].mime) =>
	picture(`data:${mime};base64,${PICTURES[kind].base64}`);
const video = (url) => ({
	type: "file",
	file: { filename: "clip.mp4", file_data: url },
});
const text = { type: "text", text: "What is this?" };
const IMAGES = { storeImageHashes: true };
const VIDEOS = { storeVideoHashes: true };
const FILM = Buffer.from("no real film, but bytes are bytes".repeat(50));

for (const kind of Object.keys(PICTURES)) {
	hashes(kind, [text, data(kind)], IMAGES);
}
hashes("several", [data("jpeg"), text, data("png"), data("gif")], IMAGES);
hashes(
	"type-found-by-bytes",
	[data("webp", "application/octet-stream")],
	IMAGES,
);
hashes(
	"not-a-picture",
	[picture("data:image/png;base64,bm8gcGljdHVyZQ==")],
	IMAGES,
);
hashes(
	"cut-short",
	[picture(`data:image/jpeg;base64,${PICTURES.jpeg.base64.slice(0, 400)}`)],
	IMAGES,
);
hashes(
	"percent-encoded",
	[
		picture(
			`data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"/>')}`,
		),
	],
	IMAGES,
);
// The request and the first chat made for it keep the hash, the chat after the search does not.
const searcher = textRoutes.find(
	({ provider, model, mapping }) =>
		provider === "openai" &&
		mapping.vision &&
		mapping.tools &&
		mapping.webSearch !== true &&
		!mapping.regions &&
		!model.stability,
);
hashes("with-searches", [text, data("png")], IMAGES, {
	body: {
		model: `openai/${searcher.model.id}`,
		tools: [{ type: "web_search" }],
	},
	times: 2,
	with: {
		upstream: searching([
			speak({
				tools: [{ id: "s1", name: "web_search", input: { query: "picture" } }],
			}),
			speak(),
		]),
	},
});
hashes("switched-off", [data("jpeg")], { storeImageHashes: false });
hashes("nobody-serves-it", [data("jpeg")], IMAGES, {
	body: { model: "custom" },
});
// Few models take videos, and the others are refused before anybody looks.
const WATCHES = textRoutes.find(
	({ provider, model, mapping }) =>
		provider === "google-ai-studio" &&
		!model.stability &&
		!mapping.stability &&
		mapping.document,
);
const watched = {
	body: { model: `${WATCHES.provider}/${WATCHES.model.id}` },
	with: { env: "all" },
};
hashes(
	"picture-elsewhere",
	[picture("https://pictures.example/cat?size=1"), data("png")],
	IMAGES,
	watched,
);
hashes(
	"video",
	[text, video(`data:video/mp4;base64,${FILM.toString("base64")}`)],
	VIDEOS,
	watched,
);
hashes(
	"two-videos-and-a-picture",
	[
		video(`data:video/mp4;base64,${FILM.toString("base64")}`),
		data("png"),
		video(
			`DATA:Video/WebM;codecs=vp9;base64,${FILM.subarray(5).toString("base64")}`,
		),
	],
	{ ...IMAGES, ...VIDEOS },
	watched,
);
