// unverified/*: keys of accounts whose email address nobody has verified, while an admin holds those back. Each case waits
// until the Blood gateway has looked at the setting, so they are slow.
import { setTimeout as sleep } from "node:timers/promises";

import { casesWith, HELLO, nextTenant } from "../lib/cases.mjs";
import { orgId, upsert } from "../lib/seed.mjs";
import { register, talk } from "./mcp.mjs";

const { call } = casesWith({ model: "openai/gpt-4o-mini", env: "openai" });
/** A little more than `gateway.unverified.EVERY_NS`. */
const LOOK_MS = 21_000;
const MODEL = "openai/gpt-4o-mini";
const MESSAGES = { model: MODEL, messages: [HELLO] };

/** Switches the setting on, with `changes` as statements about the tenant's rows and `undo` to take them back. */
const held = (setting, tenant, changes = [], undo = []) => ({
	tenant,
	before: async (redis, database) => {
		await database.query(
			upsert("system_setting", {
				id: "sign_in_protection",
				enabled: true,
				value: JSON.stringify(setting),
			}),
		);
		for (const [text, value] of changes) {
			await database.query(text, [value]);
		}
		await sleep(LOOK_MS);
	},
	after: async (redis, database) => {
		await database.query(
			"delete from system_setting where id = 'sign_in_protection'",
		);
		for (const [text, value] of undo) {
			await database.query(text, [value]);
		}
	},
});
const verified = (on) => (tenant) => [
	`update "user" set email_verified = ${on} where id = $1`,
	`parity-user-${tenant}`,
];
const kind = (name) => (tenant) => [
	`update api_key set kind = '${name}' where project_id in (select id from project where organization_id = $1)`,
	orgId(tenant),
];

function ask(
	name,
	setting,
	{
		path = "/v1/chat/completions",
		body = MESSAGES,
		change,
		undo,
		...options
	} = {},
) {
	const tenant = nextTenant();
	call(`unverified/${name}`, {
		path,
		body,
		...held(
			setting,
			tenant,
			change && [change(tenant)],
			undo && [undo(tenant)],
		),
		...options,
	});
}

const KEYS = { unverifiedKeys: "enforce" };
ask("chat", KEYS);
ask("chat-stream", KEYS, { body: { ...MESSAGES, stream: true } });
ask("chat-wrong-type", KEYS, { headers: { "Content-Type": "text/plain" } });
ask("messages", KEYS, {
	path: "/v1/messages",
	body: { ...MESSAGES, max_tokens: 20 },
});
ask("responses", KEYS, {
	path: "/v1/responses",
	body: { model: MODEL, input: "Hello" },
});
ask("models", KEYS, { path: "/v1/key", method: "GET", body: undefined });
ask("monitored", { unverifiedKeys: "monitor" });
ask("verified", KEYS, { change: verified(true), undo: verified(false) });
ask(
	"lounge",
	{ unverifiedActions: "all" },
	{
		change: kind("playground"),
		undo: kind("regular"),
	},
);
ask("actions-only", { unverifiedActions: "all" });
const tenant = nextTenant();
talk("unverified/register", [register(tenant)], held(KEYS, tenant));
