import { unsuppressTracing } from "@opentelemetry/core";

import type { Context } from "@opentelemetry/api";

const callbackQuery = /(\/bots\/callback\/[^?\s]*)\?\S*/;
const signedVideo = /^\/v1\/videos\/[^?]+\/content\?/;

export function redactBotCallback(value: string) {
	return value.replace(callbackQuery, "$1");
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
		signedVideo.test(path)
	);
}

export function manualSpanContext(path: string, parent: Context) {
	return path.startsWith("/bots/callback/")
		? unsuppressTracing(parent)
		: parent;
}
