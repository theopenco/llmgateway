// Sends the bodies in cases.mjs through the whole TypeScript gateway, to every native route that speaks
// chat completions, and compares what the provider got and what was logged with what handler.mjs says.
// Needs the seeded Postgres and a Redis of its own. `node verify.mjs [every nth request]`
import { readFileSync } from "node:fs";

import {
	ask,
	failing,
	platform,
	redis,
	sent as received,
	without,
} from "../route/gateway.mjs";
import { requests } from "./cases.mjs";
import {
	expandAllProviderRegions,
	models,
	providers,
	read,
	reading,
	sent,
	strip,
} from "./handler.mjs";

const step = Number(process.argv[2] ?? 1);
const catalogue = JSON.parse(
	readFileSync(new URL("../../catalogue.json", import.meta.url), "utf8"),
);
failing.clear();
// The routing cases leave these out on purpose.
process.env.LLM_AZURE_RESOURCE = "probe";
process.env.LLM_CLOUDFLARE_ACCOUNT_ID = "0123456789abcdef".repeat(2);
for (const id of without) {
	const { env } = providers.find((provider) => provider.id === id);
	process.env[env.required.apiKey] = `sk-${id}`;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const nothing = (value) => value ?? null;
const counts = { sent: 0, refused: 0, routes: 0 };
const differing = [];
let turn = 0;
for (const { id, providers: exported } of catalogue.models) {
	const model = models.find((found) => found.id === id);
	// No chat of the organization that asks here gets to these.
	if (
		model.enterpriseOnly ||
		model.providers.some((it) => it.realtime || it.realtimeTranscription)
	) {
		continue;
	}
	const mappings = expandAllProviderRegions(model.providers);
	const labels = new Set();
	for (const [at, found] of exported.entries()) {
		const label = `${found.providerId}/${id}${found.region ? `:${found.region}` : ""}`;
		const isOnly =
			exported.filter((other) => other.providerId === found.providerId)
				.length === 1;
		// A name without a region may be served in any that has a key.
		const isExact =
			isOnly ||
			platform.regions.some(
				([provider, region]) =>
					provider === found.providerId && region === found.region,
			);
		if (
			!found.native ||
			found.wire !== "openai" ||
			// Nobody is let through to these any more.
			found.deactivatedAtMs <= Date.now() ||
			!isExact ||
			labels.has(found.providerId)
		) {
			continue;
		}
		labels.add(found.providerId);
		counts.routes++;
		for (const [index, [name, body]] of requests.entries()) {
			if ((index + turn++) % step !== 0) {
				continue;
			}
			const data = read(body);
			// Routing wishes are refused for a pinned provider, and a session moves to where it was.
			if (data.routing || (found.whole && !data.stream)) {
				continue;
			}
			await redis.flushall();
			const answer = await ask(
				{ ...JSON.parse(body), model: label },
				{ authorization: "Bearer parity-token-t01" },
			);
			const want = await sent(model, mappings[at], data);
			const got = received[0];
			const facts = reading(data);
			const { kept, stripped } = strip(mappings[at], data);
			const row = answer.rows.at(-1) ?? {};
			const withoutId = (text) =>
				text?.replace(/"(safety_identifier|user)":"org_\w+"/, '"$1":"org"');
			const checks = {
				body: withoutId(want) === withoutId(got && JSON.stringify(got.body)),
				...(want !== undefined && {
					status: answer.status === 200,
					messages: JSON.stringify(row.messages) === facts.messages,
					tools: same(nothing(row.tools), nothing(data.tools)),
					toolChoice: same(nothing(row.toolChoice), nothing(data.tool_choice)),
					format: same(
						nothing(row.responseFormat),
						nothing(data.response_format),
					),
					temperature: same(
						nothing(row.temperature),
						nothing(kept.temperature),
					),
					maxTokens: same(nothing(row.maxTokens), nothing(kept.max_tokens)),
					topP: same(nothing(row.topP), nothing(kept.top_p)),
					effort: nothing(row.reasoningEffort) === nothing(facts.effort),
					budget: nothing(row.reasoningMaxTokens) === nothing(facts.budget),
					safetyIdentifier: same(
						nothing(row.params),
						facts.safetyIdentifier
							? { safety_identifier: facts.safetyIdentifier }
							: null,
					),
					stripped: same(
						row.routingMetadata?.strippedParameters ?? [],
						stripped,
					),
				}),
			};
			const wrong = Object.keys(checks).filter((key) => !checks[key]);
			counts[want === undefined ? "refused" : "sent"]++;
			if (wrong.length > 0) {
				differing.push(
					`${label} ${name}: ${wrong} ${answer.status} ${answer.text.slice(0, 120)}`,
				);
			}
		}
	}
}
process.stdout.write(
	`${JSON.stringify(counts)}, ${differing.length} differ\n${differing.slice(0, 40).join("\n")}\n`,
);
process.exit(differing.length > 0 ? 1 : 0);
