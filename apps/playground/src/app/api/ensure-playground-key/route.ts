import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { isLoungeId } from "@/lib/constants";
import { getUser } from "@/lib/getUser";
import {
	ensurePlaygroundKey,
	setPlaygroundKeyCookies,
} from "@/lib/playground-key";
import { readJsonBody } from "@/lib/read-json-body";

import type { NextRequest } from "next/server";

export async function POST(req: NextRequest) {
	const bodyPromise = readJsonBody<{ projectId?: string } | null>(req);
	const user = await getUser();
	const cookieStore = await cookies();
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
	const { projectId } = bodyResult.body ?? {};
	if (!projectId) {
		return NextResponse.json({ error: "Missing projectId" }, { status: 400 });
	}
	if (!isLoungeId(projectId)) {
		return NextResponse.json({ error: "Invalid projectId" }, { status: 400 });
	}

	const ensured = await ensurePlaygroundKey(
		req.headers,
		cookieStore,
		projectId,
	);
	if (!ensured.ok) {
		return NextResponse.json(
			{ error: "Failed to ensure key", code: ensured.code },
			{ status: ensured.status },
		);
	}

	// httpOnly cookies on the playground domain, read by the API routes.
	setPlaygroundKeyCookies(
		cookieStore,
		projectId,
		ensured.token,
		ensured.maxAge,
	);
	return NextResponse.json({ ok: true });
}
