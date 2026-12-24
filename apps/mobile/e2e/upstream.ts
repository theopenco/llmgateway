import { readFileSync } from "node:fs";
import process from "node:process";

import { accountUpstream } from "./account-upstream";
import { canvasUpstream } from "./canvas-upstream";
import { connectorUpstream } from "./connector-upstream";
import { escapeUpstream } from "./escape-upstream";
import { projectUpstream } from "./project-upstream";
import { skillUpstream } from "./skill-upstream";
import {
	mockOpenAIServer,
	getMockVideos,
	setMockVideoAsset,
	setMockAudioAsset,
	setMockVideoStatus,
	startMockServer,
} from "../../gateway/dist/test-utils/mock-openai-server.js";
import { startMockRealtimeServer } from "../../gateway/dist/test-utils/mock-realtime-server.js";

if (!process.env.STACK_SUFFIX || !process.env.GATEWAY_PORT) {
	throw new Error(
		"Load an isolated stack environment before starting the mock provider.",
	);
}

const image = readFileSync(
	new URL("../../gateway/src/test-fixtures/test-image.png", import.meta.url),
).toString("base64");
setMockVideoAsset(
	readFileSync(new URL("./fixtures/test-video.mp4", import.meta.url)),
);
const voiceWav = readFileSync(
	new URL("../../gateway/src/test-fixtures/test-audio.wav", import.meta.url),
);
setMockAudioAsset("wav", voiceWav);
let voicePcm: Buffer | undefined;
for (let offset = 12; offset + 8 <= voiceWav.length;) {
	const length = voiceWav.readUInt32LE(offset + 4);
	if (voiceWav.toString("ascii", offset, offset + 4) === "data") {
		voicePcm = voiceWav.subarray(offset + 8, offset + 8 + length);
		break;
	}
	offset += 8 + length + (length % 2);
}
if (!voicePcm?.length) {
	throw new Error("The voice fixture has no PCM data.");
}
for (const format of ["mp3", "aac", "flac", "opus"]) {
	setMockAudioAsset(
		format,
		readFileSync(new URL(`./fixtures/test-audio.${format}`, import.meta.url)),
	);
}
setInterval(() => {
	for (const job of getMockVideos()) {
		const createdAtMs = job.created_at * 1000;
		const age = Date.now() - createdAtMs;
		if (job.status === "queued" && age >= 2000) {
			setMockVideoStatus(job.id, "in_progress", { progress: 50 });
		} else if (job.status === "in_progress" && age >= 5000) {
			setMockVideoStatus(job.id, "completed");
		}
	}
}, 1000).unref();
function imageResponse(count: number, stream: boolean, type: string) {
	if (stream) {
		return new Response(
			`data: ${JSON.stringify({ type, b64_json: image })}\n\n`,
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	}
	return Response.json({
		created: Math.floor(Date.now() / 1000),
		data: Array.from({ length: count }, () => ({ b64_json: image })),
	});
}
const svg = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" rx="24" fill="#0f766e"/><circle cx="60" cy="52" r="26" fill="#a3e635"/><rect x="34" y="84" width="52" height="12" rx="6" fill="#f0fdfa"/></svg>',
).toString("base64");
mockOpenAIServer.post("/v1/images/generations", async (context) => {
	const body = await context.req.json<{
		n?: number;
		stream?: boolean;
		output_format?: string;
	}>();
	if (body.output_format === "svg") {
		return Response.json({
			created: Math.floor(Date.now() / 1000),
			data: [{ b64_json: svg }],
			output_format: "svg",
		});
	}
	return imageResponse(
		body.n ?? 1,
		!!body.stream,
		"image_generation.completed",
	);
});
mockOpenAIServer.post("/v1/images/edits", async (context) => {
	const body = await context.req.parseBody();
	if (!body.image && !body["image[]"]) {
		return context.json(
			{ error: { message: "A reference image is required." } },
			400,
		);
	}
	return imageResponse(
		Number(body.n ?? 1),
		String(body.stream).toLowerCase() === "true",
		"image_edit.completed",
	);
});

// Dictation arrives as one recording, which has to be a WAV with sound in it.
mockOpenAIServer.post("/v1/audio/transcriptions", async (context) => {
	const { file } = await context.req.parseBody();
	const wav =
		file instanceof File
			? Buffer.from(await file.arrayBuffer())
			: Buffer.alloc(0);
	if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.length <= 44) {
		return context.json({ error: { message: "The recording is empty." } }, 400);
	}
	return context.json({
		text: "Welcome to the Lounge.",
		duration: (wav.length - 44) / wav.readUInt32LE(28),
	});
});

const voiceFixture = Buffer.concat(Array<Buffer>(4).fill(voicePcm));

void startMockServer(
	Number(process.env.GATEWAY_PORT) + 8,
	async (request) =>
		await ((await accountUpstream(request)) ??
			(await escapeUpstream(request)) ??
			(await canvasUpstream(request)) ??
			(await connectorUpstream(request)) ??
			(await skillUpstream(request)) ??
			(await projectUpstream(request)) ??
			mockOpenAIServer.fetch(request)),
	"127.0.0.1",
)
	.then((url) => {
		startMockRealtimeServer(
			Number(process.env.GATEWAY_PORT) + 9,
			url,
			voiceFixture,
		);
	})
	.catch((error: unknown) => {
		process.stderr.write(
			`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
		);
		process.exitCode = 1;
	});
