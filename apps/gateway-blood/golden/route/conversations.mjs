// The keys conversations without a session are known by, around the length that counts, as the compiled
// TypeScript derives them: route-conversations.json. Run through generate.sh.
import { writeFileSync } from "node:fs";

const { deriveConversationAffinityKey } = await import(
	new URL(
		"../../../../apps/gateway/dist/lib/preferred-provider.js",
		import.meta.url,
	).href
);
const user = (content) => ({ role: "user", content });
const system = { role: "system", content: 'Be "brief"\n\u2028é😀\u0001' };
const cuts = Array.from({ length: 6 }, (_, i) => [
	user("x".repeat(32_750 + i) + '😀é"'.repeat(20)),
]);
const conversations = [
	[user("hi")],
	[user("")],
	[user("hi"), { role: "assistant", content: "yes" }, user("more")],
	[system, user("hi")],
	[system],
	[],
	[{ role: "assistant", content: null }, user("hi")],
	[{ role: "assistant", tool_calls: [] }, user("hi")],
	[{ ...user("hi"), name: "ann" }],
	[
		user([
			{ type: "text", text: "a", cache_control: { type: "ephemeral" } },
			{ type: "text", text: "b".repeat(40_000) },
		]),
	],
	[{ role: "system", content: "s".repeat(40_000) }, user("one")],
	[{ role: "system", content: "s".repeat(40_000) }, user("two")],
	...cuts,
];
const cases = conversations.map((messages) => ({
	secret: process.env.GATEWAY_API_KEY_HASH_SECRET,
	messages,
	key: deriveConversationAffinityKey(messages),
}));
writeFileSync(
	`${process.env.GOLDEN_OUT}/route-conversations.json`,
	`[\n${cases.map((value) => JSON.stringify(value)).join(",\n")}\n]\n`,
);
process.stdout.write(`${cases.length} conversations\n`);
process.exit(0);
