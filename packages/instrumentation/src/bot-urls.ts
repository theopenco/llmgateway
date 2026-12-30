import { unsuppressTracing } from "@opentelemetry/core";

import type { Context } from "@opentelemetry/api";

function isCredentialPath(path: string) {
	return (
		path.includes("/bots/callback/") ||
		(path.endsWith("/content") && /\/v1\/video(?:s|-assets)\//.test(path))
	);
}

export function redactCredentialQuery(value: string) {
	const query = value.indexOf("?");
	return query >= 0 && isCredentialPath(value.slice(0, query))
		? value.slice(0, query) + value.slice(query).replace(/^\S+/, "")
		: value;
}

export function hasCredentialQuery(url = "") {
	const [path, query] = url.split("?", 2);
	return (
		path.startsWith("/bots/callback/") ||
		(query !== undefined && isCredentialPath(path))
	);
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
	return isCredentialPath(path) ? unsuppressTracing(parent) : parent;
}
