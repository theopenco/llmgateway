import { unsuppressTracing } from "@opentelemetry/core";

import type { Context } from "@opentelemetry/api";

const credentialQuery =
	/(\/bots\/callback\/[^?\s]*|\/v1\/videos\/[^?\s]+\/content)\?\S*/;
const credentialPath = /^\/(?:bots\/callback\/|v1\/videos\/.+\/content$)/;

export function redactCredentialQuery(value: string) {
	return value.replace(credentialQuery, "$1");
}

export function hasCredentialQuery(path = "") {
	return path.startsWith("/bots/callback/") || credentialQuery.test(path);
}

export function isCredentialUrl({
	origin,
	path,
}: {
	origin: string;
	path: string;
}) {
	return (
		(origin === "https://hooks.slack.com" &&
			(path.startsWith("/commands/") || path.startsWith("/services/"))) ||
		(origin === "https://files.slack.com" && path.startsWith("/upload/")) ||
		(origin === "https://discord.com" &&
			path.startsWith("/api/v10/webhooks/")) ||
		hasCredentialQuery(path)
	);
}

export function manualSpanContext(path: string, parent: Context) {
	return credentialPath.test(path) ? unsuppressTracing(parent) : parent;
}
