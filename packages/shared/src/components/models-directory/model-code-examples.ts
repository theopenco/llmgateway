import { requiresVideoLipSyncInputs } from "@/video-generation-config";

import type { Language } from "prism-react-renderer";

export interface ModelCodeExample {
	id: "curl" | "openai" | "ai-sdk";
	label: string;
	language: Language;
	code: string;
}

export interface ModelCodeExampleOptions {
	/** Model id as sent to the gateway, with or without a provider prefix. */
	modelId: string;
	output?: readonly string[] | null;
	/** Clip lengths the mapping accepts, ascending. */
	videoSeconds?: readonly number[] | null;
	imageInputRequired?: boolean | null;
	/** The model returns SVG documents instead of raster images. */
	svgOnly?: boolean | null;
}

function curl(path: string, body: Record<string, unknown>): string {
	return `curl -sS --fail -X POST https://api.llmgateway.io/v1/${path} \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \\
  -d '${JSON.stringify(body, null, 2)}'`;
}

function videoExamples({
	modelId,
	videoSeconds,
	imageInputRequired,
}: ModelCodeExampleOptions): ModelCodeExample[] {
	const seconds =
		videoSeconds?.find((length) => length >= 5) ?? videoSeconds?.at(-1) ?? 5;
	const prompt = "A paper boat drifts down a rain-soaked street at dusk";
	const lipSync = requiresVideoLipSyncInputs(modelId);
	const examples: ModelCodeExample[] = [
		{
			id: "curl",
			label: "cURL",
			language: "bash",
			code: `VIDEO_ID=$(${curl("videos", {
				model: modelId,
				prompt,
				seconds,
				...(imageInputRequired
					? { image: { image_url: "https://example.com/first-frame.png" } }
					: {}),
				...(lipSync
					? {
							input_reference: {
								image_url: "https://example.com/presenter.png",
							},
							reference_audios: ["https://example.com/script.mp3"],
						}
					: {}),
			})} | jq -r .id)

# Wait for the job to finish
while true; do
  STATUS=$(curl -sS --fail "https://api.llmgateway.io/v1/videos/$VIDEO_ID" \\
    -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" | jq -r .status)
  case "$STATUS" in
    queued | in_progress) sleep 5 ;;
    *) break ;;
  esac
done

# Writes nothing unless the video is ready
curl --fail "https://api.llmgateway.io/v1/videos/$VIDEO_ID/content" \\
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \\
  --output video.mp4`,
		},
	];
	if (!lipSync) {
		examples.push({
			id: "ai-sdk",
			label: "AI SDK",
			language: "typescript",
			code: `import { writeFile } from "node:fs/promises";
import { llmgateway } from "@llmgateway/ai-sdk-provider";
import { experimental_generateVideo as generateVideo } from "ai";

const { video } = await generateVideo({
  model: llmgateway.video("${modelId}"),
  prompt: ${
		imageInputRequired
			? `{
    text: "${prompt}",
    image: "https://example.com/first-frame.png",
  }`
			: `"${prompt}"`
	},
  duration: ${seconds},
  poll: { intervalMs: 5_000, timeoutMs: 600_000 },
});

await writeFile("video.mp4", video.uint8Array);`,
		});
	}
	return examples;
}

const IMAGE_PROMPT = "A cozy cabin in a snowy valley under the northern lights";
const EDIT_PROMPT = "Repaint this photo as a watercolor";

/** Models that only edit reject a request without a source image. */
function imageEditExamples(modelId: string): ModelCodeExample[] {
	return [
		{
			id: "curl",
			label: "cURL",
			language: "bash",
			code: `${curl("images/edits", {
				model: modelId,
				prompt: EDIT_PROMPT,
				images: [{ image_url: "https://example.com/photo.png" }],
			})} \\
  | jq -r '.data[0].b64_json' | base64 --decode > image.png`,
		},
		{
			id: "openai",
			label: "OpenAI SDK",
			language: "typescript",
			code: `import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.LLM_GATEWAY_API_KEY, // or your API key string
  baseURL: "https://api.llmgateway.io/v1/"
});

const response = await client.images.edit({
  model: "${modelId}",
  prompt: "${EDIT_PROMPT}",
  image: createReadStream("photo.png"),
});

await writeFile(
  "image.png",
  Buffer.from(response.data[0].b64_json, "base64"),
);`,
		},
	];
}

function imageExamples({
	modelId,
	imageInputRequired,
	svgOnly,
}: ModelCodeExampleOptions): ModelCodeExample[] {
	if (imageInputRequired) {
		return imageEditExamples(modelId);
	}
	const file = svgOnly ? "image.svg" : "image.png";
	return [
		{
			id: "curl",
			label: "cURL",
			language: "bash",
			code: `${curl("images/generations", { model: modelId, prompt: IMAGE_PROMPT })} \\
  | jq -r '.data[0].b64_json' | base64 --decode > ${file}`,
		},
		{
			id: "openai",
			label: "OpenAI SDK",
			language: "typescript",
			code: `import { writeFile } from "node:fs/promises";
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.LLM_GATEWAY_API_KEY, // or your API key string
  baseURL: "https://api.llmgateway.io/v1/"
});

const response = await client.images.generate({
  model: "${modelId}",
  prompt: "${IMAGE_PROMPT}",
});

await writeFile(
  "${file}",
  Buffer.from(response.data[0].b64_json, "base64"),
);`,
		},
		{
			id: "ai-sdk",
			label: "AI SDK",
			language: "typescript",
			code: `import { writeFile } from "node:fs/promises";
import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import { generateImage } from "ai";

const llmgateway = createLLMGateway({ apiKey: process.env.LLM_GATEWAY_API_KEY });

const { image } = await generateImage({
  model: llmgateway.image("${modelId}"),
  prompt: "${IMAGE_PROMPT}",
});

await writeFile("${file}", image.uint8Array);`,
		},
	];
}

function chatExamples({
	modelId,
}: ModelCodeExampleOptions): ModelCodeExample[] {
	return [
		{
			id: "curl",
			label: "cURL",
			language: "bash",
			code: `curl -X POST https://api.llmgateway.io/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \\
  -d '{
  "model": "${modelId}",
  "messages": [
    {"role": "user", "content": "Hello, how are you?"}
  ]
}'`,
		},
		{
			id: "openai",
			label: "OpenAI SDK",
			language: "typescript",
			code: `import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.LLM_GATEWAY_API_KEY, // or your API key string
  baseURL: "https://api.llmgateway.io/v1/"
});

const response = await client.chat.completions.create({
  model: "${modelId}",
  messages: [
    { role: "user", content: "Hello, how are you?" }
  ]
});

console.log(response.choices[0].message.content);`,
		},
		{
			id: "ai-sdk",
			label: "AI SDK",
			language: "typescript",
			code: `import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import { generateText } from "ai";

const llmgateway = createLLMGateway({ apiKey: process.env.LLM_GATEWAY_API_KEY });

const { text } = await generateText({
  model: llmgateway("${modelId}"),
  prompt: "Write a vegetarian lasagna recipe for 4 people.",
});`,
		},
	];
}

/** Runnable requests for the endpoint that serves the model's output. */
export function getModelCodeExamples(
	options: ModelCodeExampleOptions,
): ModelCodeExample[] {
	if (options.output?.includes("video")) {
		return videoExamples(options);
	}
	if (options.output?.includes("image")) {
		return imageExamples(options);
	}
	return chatExamples(options);
}
