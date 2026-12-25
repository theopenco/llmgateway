import { reportEmailNotVerified } from "@llmgateway/shared/unverified-accounts-client";

/** Asks this app's server to have the project's Lounge key ready in a cookie. */
export async function requestEnsuredKey(
	projectId: string,
	signal?: AbortSignal,
): Promise<Response> {
	const response = await fetch("/api/ensure-playground-key", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ projectId }),
		signal,
	});
	await reportEmailNotVerified(response);
	return response;
}
