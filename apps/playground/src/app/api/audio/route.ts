import { NextResponse } from "next/server";

import { getUser } from "@/lib/getUser";
import { resolvePlaygroundKey } from "@/lib/playground-key";
import { readJsonBody } from "@/lib/read-json-body";

import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { getGatewayApiBaseUrl } from "@llmgateway/shared/gateway-url";
import { LOUNGE_SOURCE } from "@llmgateway/shared/lounge-source";

export const maxDuration = 120;

interface AudioRequestBody {
	model: string;
	input: string;
	voice?: string;
	response_format?: string;
	speed?: number;
	instructions?: string;
}

function getSpeechErrorMessage(body: unknown, fallback: string): string {
	if (typeof body === "string" && body.length > 0) {
		return body;
	}
	if (body && typeof body === "object" && "error" in body) {
		const error = (body as { error: unknown }).error;
		if (typeof error === "string" && error.length > 0) {
			return error;
		}
		if (
			error &&
			typeof error === "object" &&
			"message" in error &&
			typeof (error as { message: unknown }).message === "string"
		) {
			return (error as { message: string }).message;
		}
	}
	return fallback;
}

export async function POST(req: Request) {
	const bodyPromise = readJsonBody<AudioRequestBody>(req);
	const user = await getUser();
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const bodyResult = await bodyPromise;
	if (!bodyResult.ok) {
		return NextResponse.json(
			{ error: "Invalid JSON payload" },
			{ status: 400 },
		);
	}
	const body = bodyResult.body;

	if (typeof body.model !== "string" || !body.model.trim()) {
		return NextResponse.json(
			{ error: "Missing speech model" },
			{ status: 400 },
		);
	}

	if (typeof body.input !== "string" || !body.input.trim()) {
		return NextResponse.json(
			{ error: "Missing input text for speech generation" },
			{ status: 400 },
		);
	}

	// Resolved after validation: it can issue a key.
	const apiKey = await resolvePlaygroundKey(req);
	if (!apiKey) {
		return NextResponse.json({ error: "Missing API key" }, { status: 400 });
	}

	const noFallback = req.headers.get("x-no-fallback");

	// Abort just under maxDuration so a hung gateway connection surfaces as a
	// 504 instead of an opaque function timeout. Long TTS inputs can take well
	// over a minute, so the timeout stays generous.
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 110_000);

	let response: Response;
	try {
		response = await fetch(`${getGatewayApiBaseUrl()}/audio/speech`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
				...forwardedIpHeaders(req.headers),
				"x-source": LOUNGE_SOURCE,
				...(noFallback ? { "x-no-fallback": noFallback } : {}),
			},
			body: JSON.stringify({
				model: body.model,
				input: body.input,
				...(body.voice ? { voice: body.voice } : {}),
				...(body.response_format
					? { response_format: body.response_format }
					: {}),
				...(body.speed !== undefined ? { speed: body.speed } : {}),
				...(body.instructions ? { instructions: body.instructions } : {}),
			}),
			signal: controller.signal,
		});
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") {
			return NextResponse.json(
				{ error: "Speech generation timed out" },
				{ status: 504 },
			);
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}

	if (!response.ok) {
		const text = await response.text();
		let parsed: unknown = null;
		if (text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = text;
			}
		}
		return NextResponse.json(
			{ error: getSpeechErrorMessage(parsed, "Speech generation failed") },
			{ status: response.status },
		);
	}

	const buffer = Buffer.from(await response.arrayBuffer());
	const mediaType = response.headers.get("content-type") ?? "audio/mpeg";

	return NextResponse.json({
		audio: { base64: buffer.toString("base64"), mediaType },
	});
}
