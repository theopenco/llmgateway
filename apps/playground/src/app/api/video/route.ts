import { NextResponse } from "next/server";

import { getUser } from "@/lib/getUser";
import { missingKeyMessage, resolvePlaygroundKey } from "@/lib/playground-key";
import { readJsonBody } from "@/lib/read-json-body";

import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";
import { getGatewayApiBaseUrl } from "@llmgateway/shared/gateway-url";
import { LOUNGE_SOURCE } from "@llmgateway/shared/lounge-source";

import { getGatewayErrorMessage, readGatewayResponseBody } from "./utils";

export const maxDuration = 60;

export async function POST(req: Request) {
	const bodyPromise = readJsonBody(req);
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
	const requestBody = bodyResult.body;
	// Without a model the gateway default applies.
	if (
		typeof requestBody !== "object" ||
		requestBody === null ||
		Array.isArray(requestBody) ||
		("model" in requestBody && typeof requestBody.model !== "string")
	) {
		return NextResponse.json(
			{ error: "Invalid video request" },
			{ status: 400 },
		);
	}

	// Resolved after validation: it can issue a key.
	const apiKey = await resolvePlaygroundKey(req);
	if (!apiKey) {
		return NextResponse.json(
			{ error: missingKeyMessage(req) },
			{ status: 400 },
		);
	}
	const noFallback = req.headers.get("x-no-fallback");

	const response = await fetch(`${getGatewayApiBaseUrl()}/videos`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
			...forwardedIpHeaders(req.headers),
			"x-source": LOUNGE_SOURCE,
			...(noFallback ? { "x-no-fallback": noFallback } : {}),
		},
		body: JSON.stringify(requestBody),
	});

	const responseBody = await readGatewayResponseBody(response);

	if (!response.ok) {
		return NextResponse.json(
			{ error: getGatewayErrorMessage(responseBody, "Video creation failed") },
			{ status: response.status },
		);
	}

	return NextResponse.json(responseBody);
}
