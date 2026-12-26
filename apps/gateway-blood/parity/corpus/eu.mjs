// eu/*: chats on the gateway of the EU, which routes to deployments there and keeps nothing.
import { casesWith, HELLO } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { FOUR } from "../lib/providers.mjs";

const { chat, both, call } = casesWith({
	env: "europe",
	model: "claude-sonnet-4-6",
	upstream: speak(),
});

// One provider everywhere, a region of each kind, several of them, one with a root of its own, and none.
for (const model of [
	"mistral-small-2506",
	"kolibri-1",
	"claude-sonnet-4-6",
	"claude-opus-5",
	"claude-fable-5-2",
	"gemini-3.8-flash",
	"glm-5.3",
	"glm-5.3-flash",
	"qwen-plus",
	"gpt-oss-20b",
	"gpt-4o-mini",
	FOUR.id,
	"auto",
	"smart",
	"custom",
	"claude-sonnet-4-5",
]) {
	both(`eu/${model}`, { model });
}
for (const model of [
	"anthropic/claude-sonnet-4-6",
	"aws-bedrock/claude-sonnet-4-6",
	"aws-bedrock/claude-sonnet-4-6:eu",
	"aws-bedrock/claude-sonnet-4-6:us",
	"aws-bedrock/claude-sonnet-4-6:global",
	"aws-bedrock/claude-sonnet-4-6:nowhere",
	"vertex-anthropic/claude-sonnet-4-6",
	"google-vertex/gemini-3.8-flash",
	"mistral/glm-5.3",
	"alibaba/glm-5.3",
	"hetzner/glm-5.3",
	"openai/gpt-4o-mini",
	"openai/nothing",
	"nothing",
	"acme/m",
	"custom/m",
	"llmgateway/auto",
]) {
	chat(`eu/named/${model}`, { model });
}

for (const tenant of [
	"byok_several",
	"hybrid_several",
	"custom_own",
	"policy_gdpr",
	"policy_nothing_kept",
	"policy_one_allowed",
	"dev_fresh",
]) {
	chat(`eu/${tenant}/standard`, {}, { tenant, coldOnly: true });
	chat(
		`eu/${tenant}/mistral`,
		{ model: "mistral-small-2506" },
		{ tenant, coldOnly: true },
	);
	chat(`eu/${tenant}/own`, { model: "acme/m" }, { tenant, coldOnly: true });
	chat(
		`eu/${tenant}/unknown-setting`,
		{ temperature: "hot" },
		{ tenant, coldOnly: true, expect: 400 },
	);
}

for (const status of [400, 401, 429, 500]) {
	for (const model of ["claude-sonnet-4-6", "mistral-small-2506", "glm-5.3"]) {
		both(
			`eu/fails-${status}/${model}`,
			{ model },
			{ upstream: [fail(status), speak()], poisons: true },
		);
		chat(
			`eu/fails-always-${status}/${model}`,
			{ model },
			{ upstream: fail(status), poisons: true, coldOnly: true },
		);
	}
}

const SEARCHING = { tools: [{ type: "web_search" }] };
for (const model of ["mistral-small-2506", "claude-sonnet-4-6"]) {
	chat(`eu/search/${model}`, { model, ...SEARCHING }, { coldOnly: true });
}
chat("eu/session", {}, { headers: { "x-session-id": "eu-session" } });
chat(
	"eu/tools",
	{
		tools: [
			{
				type: "function",
				function: { name: "get_time", parameters: { type: "object" } },
			},
		],
	},
	{ upstream: speak({ tools: [{ id: "1", name: "get_time", input: {} }] }) },
);
call("eu/messages", {
	path: "/v1/messages",
	body: { model: "claude-sonnet-4-6", max_tokens: 100, messages: [HELLO] },
});
