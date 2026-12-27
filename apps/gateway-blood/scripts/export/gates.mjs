/** What binds a request because of its path: `PATH_RATE_LIMITS` in its order, and which of it is inference. */
const { INFLIGHT_LIMITED_KEYS, PATH_RATE_LIMITS, resolvePathRateLimit } =
	await import(
		new URL("../../../../packages/shared/dist/spend-tier.js", import.meta.url)
			.href
	);
const { getInferenceApiOrigin } = await import(
	new URL("../../../gateway/dist/middleware/rejection-log.js", import.meta.url)
		.href
);

const AIRSIDE = "/v1/internal/airside/inference";

const gate = ({ prefix, exact = false, method }, limit) => ({
	key: limit.key,
	prefix,
	exact,
	posts: method === "POST",
	rpm: [limit.defaultRpm, limit.devDefaultRpm, limit.chatDefaultRpm],
	counts: INFLIGHT_LIMITED_KEYS.has(limit.key),
	// Another line may have the prefix itself, but nothing below it.
	origin: getInferenceApiOrigin(exact ? prefix : `${prefix}/x`, "POST"),
});

export const gates = [
	// It is limited as the chats it passes on.
	gate({ prefix: AIRSIDE, exact: true }, resolvePathRateLimit(AIRSIDE)),
	...PATH_RATE_LIMITS.map((limit) => gate(limit, limit)),
];
