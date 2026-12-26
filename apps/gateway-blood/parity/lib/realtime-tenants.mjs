import { hashToken, orgId, upsert } from "./seed.mjs";

// Customers the realtime comparisons need and the parity tenants do not have.
export const at = (days) =>
	new Date(Date.now() + days * 86_400_000)
		.toISOString()
		.slice(0, 23)
		.replace("T", " ");
const policy = (value) => ({
	provider_compliance_policy: JSON.stringify({ enabled: true, ...value }),
});
const modes = (mode, providerKeys) => ({ project: { mode }, providerKeys });

export const REALTIME_TENANTS = {
	devpass: { org: { kind: "devpass", dev_plan: "lite" } },
	chatplan: { org: { kind: "chat", chat_plan: "starter" } },
	policyopenai: { org: policy({ blockedProviders: ["openai"] }) },
	policylists: { org: policy({ blockedModels: ["gpt-4o-transcribe"] }) },
	policyallowed: {
		key: policy({ allowedModels: ["gpt-realtime", "gpt-4o-mini-transcribe"] }),
	},
	policyzero: { org: policy({ zeroDataRetention: true }) },
	restricted: {
		org: {
			provider_access_restriction: JSON.stringify({
				...{ mode: "deny", providers: ["openai"], models: [], mappings: [] },
			}),
		},
	},
	blocked: { org: { status: "deleted", block_reason: "staff wrote this" } },
	childsafety: {
		org: { status: "inactive", block_reason: "child_safety_review" },
	},
	risky: { org: { risk_flagged: true } },
	ungranted: { member: { columns: { role: "developer" } } },
	ended: { key: { expires_at: at(-1) } },
	platform: { key: { key_type: "platform_secret" } },
	rtmanaged: {},
	rtmode: { project: { mode: "other" } },
	kept: { org: { safety_identifier: 'org "kept"' } },
	rtdeny: { rules: [["deny_models", { models: ["gpt-realtime"] }]] },
	rtdenyheard: {
		rules: [
			["deny_models", { models: ["gpt-4o-transcribe", "gpt-transcribe"] }],
		],
	},
	rtprovider: { rules: [["deny_providers", { providers: ["openai"] }]] },
	rtip: { rules: [["allow_ip_cidrs", { ipCidrs: ["198.51.100.0/24"] }]] },
	rtlimit: {
		rateLimits: [{ provider: "openai", model: "gpt-realtime", max_rpm: 1 }],
	},
	rtlimitall: {
		rateLimits: [{ provider: null, model: null, max_rpm: 1, max_rpd: 5 }],
	},
	rtown: modes("api-keys", [{ provider: "openai" }]),
	rtownurl: modes("api-keys", [
		{ provider: "openai", base_url: "https://proxy.example/v1" },
	]),
	rtownmodels: modes("api-keys", [
		{ provider: "openai", allowed_models: ["gpt-realtime", "gpt-transcribe"] },
	]),
	rtownother: modes("api-keys", [
		{ provider: "openai", allowed_models: ["gpt-4o"] },
	]),
	rtownazure: modes("api-keys", [
		{
			provider: "azure",
			options: JSON.stringify({
				azure_resource: "mine",
				azure_deployment_name: "my deployment",
			}),
		},
	]),
	rtownazureurl: modes("hybrid", [
		{ provider: "azure", base_url: "https://mine.example/" },
	]),
	rthybrid: modes("hybrid", [{ provider: "xai" }]),
	rtcapped: { org: { created_at: at(0), credits: "5" } },
	rtusers: { project: { end_user_enabled: true } },
	rtunicode: { org: { safety_identifier: "org_ü" } },
};

/** `ungranted` is a member no project was given to. */
export async function withdrawGrant(db) {
	await db.query(
		"delete from user_project where id = 'parity-user-project-ungranted'",
	);
}
/** What a session key of an end user looks like. */
export const END_USER = "es_realtime";
/** A customer of a customer, who pays from a wallet. */
export async function seedEndUser(db) {
	const owner = {
		project_id: "parity-project-rtusers",
		organization_id: orgId("rtusers"),
	};
	const customer = { end_customer_id: "realtime-customer" };
	for (const [table, row] of [
		[
			"end_customer",
			{ id: "realtime-customer", external_id: "realtime", ...owner },
		],
		[
			"wallet",
			{ id: "realtime-wallet", ...customer, balance: "7.25", ...owner },
		],
		[
			"api_key",
			{
				...{
					id: "realtime-aggregate",
					project_id: owner.project_id,
					created_by: "parity-user-rtusers",
				},
				...{
					description: "end users",
					token_hash: "realtime-aggregate",
					token_masked: "none",
				},
				...{
					key_type: "end_user_customer",
					end_customer_wallet_id: "realtime-wallet",
				},
			},
		],
		[
			"end_user_session",
			{
				...{
					id: "realtime-session",
					token_hash: hashToken(END_USER),
					expires_at: at(1),
				},
				...{
					...customer,
					wallet_id: "realtime-wallet",
					created_by: "parity-user-rtusers",
					...owner,
				},
			},
		],
	]) {
		await db.query(upsert(table, row));
	}
}
