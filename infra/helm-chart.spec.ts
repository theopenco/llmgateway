import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

const CHART = fileURLToPath(new URL("./helm/llmgateway", import.meta.url));

const SECRETS = {
	"auth.authSecret": "auth",
	"auth.gatewayApiKeyHashSecret": "hash",
	"postgresql.password": "a+b/c=",
	"redis.password": "cache",
	"storageRedis.password": "storage",
};

function settings(values: Record<string, string>) {
	return Object.entries(values).flatMap(([name, value]) => [
		"--set-string",
		`${name}=${value.replaceAll(",", "\\,")}`,
	]);
}

function helm(values: Record<string, string>) {
	return spawnSync("helm", ["template", "test", CHART, ...settings(values)], {
		encoding: "utf8",
	});
}

function render(values: Record<string, string>) {
	const { status, stdout, stderr } = helm(values);
	expect(stderr).toBe("");
	expect(status).toBe(0);
	const manifests = stdout.split(/^---$/m);
	return (kind: string, component: string) => {
		const found = manifests.filter(
			(manifest) =>
				manifest.includes(`\nkind: ${kind}\n`) &&
				manifest.includes(`\n  name: test-llmgateway${component}\n`),
		);
		expect(found).toHaveLength(1);
		return found[0];
	};
}

// CI runners ship Helm. Without it a local run has nothing to test.
const hasHelm = spawnSync("helm", ["version"]).status === 0;

describe.skipIf(!hasHelm && !process.env.CI)("Helm chart defaults", () => {
	test.each(Object.keys(SECRETS))(
		"%s has to be set to a secret nobody can look up",
		(name) => {
			for (const value of [
				"",
				"changeme",
				"change-me-to-a-random-secret,old",
				",change-me-to-a-random-secret",
				"change_this_secure_password",
				"your-secret-key-here",
				"redis_dev_password",
				"llmgateway",
			]) {
				const { status, stderr } = helm({ ...SECRETS, [name]: value });
				expect(status).not.toBe(0);
				expect(stderr).toContain(`Set ${name} to a random secret`);
			}
		},
	);

	test("the error names every secret that is missing", () => {
		expect(helm({}).stderr).toContain(
			`Set ${Object.keys(SECRETS).join(", ")} to`,
		);
	});

	test("an old gateway secret stays readable while it is rotated out", () => {
		const rotating = "new,change-me-to-a-random-secret";
		const find = render({
			...SECRETS,
			"auth.gatewayApiKeyHashSecret": rotating,
		});
		expect(find("Secret", "")).toContain(
			`GATEWAY_API_KEY_HASH_SECRET: "${rotating}"`,
		);
	});

	test("a generated password survives the connection string", () => {
		const secret = render(SECRETS)("Secret", "");
		const url = new URL(/DATABASE_URL: "(.*)"/.exec(secret)![1]);
		expect(decodeURIComponent(url.password)).toBe(
			SECRETS["postgresql.password"],
		);
		expect(secret).toContain('POSTGRES_PASSWORD: "a+b/c="');
	});

	test.each([
		["the chart's Secret", SECRETS, "test-llmgateway"],
		["an existing Secret", { existingSecret: "mine" }, "mine"],
	])("both Redis need a password from %s", (_, values, secretName) => {
		const find = render(values);
		for (const [component, key] of [
			["-redis", "REDIS_PASSWORD"],
			["-redis-storage", "STORAGE_REDIS_PASSWORD"],
		]) {
			const redis = find("StatefulSet", component);
			expect(redis).toMatch(
				/exec redis-server .*--requirepass "\$\{REDISCLI_AUTH:\?/,
			);
			expect(redis).toMatch(
				new RegExp(
					`name: REDISCLI_AUTH\\s+valueFrom:\\s+secretKeyRef:\\s+name: ${secretName}\\s+key: ${key}\\n`,
				),
			);
		}
	});

	test("only the API, gateway and worker reach the datastores", () => {
		const policy = render(SECRETS)("NetworkPolicy", "-datastores");
		expect(policy).toContain("values: [postgresql, redis, redis-storage]");
		expect(policy.match(/values: \[.*\]/g)).toHaveLength(2);
		expect(policy).toContain("values: [api, gateway, worker]");
		expect(policy.match(/app\.kubernetes\.io\/instance: test/g)).toHaveLength(
			3,
		);
	});

	// An upgrade that reuses the values of an older chart has no `enabled`.
	test.each([
		{ values: ["networkPolicy=null"], isProtected: true },
		{
			values: [
				"networkPolicy.enabled=null",
				"networkPolicy.extraFrom[0].podSelector.matchLabels.app=backup",
			],
			isProtected: true,
		},
		{ values: ["networkPolicy.enabled=false"], isProtected: false },
	])("$values keeps the policy: $isProtected", ({ values, isProtected }) => {
		const { status, stdout } = spawnSync(
			"helm",
			[
				"template",
				"test",
				CHART,
				...values.flatMap((value) => ["--set", value]),
				...settings(SECRETS),
			],
			{ encoding: "utf8" },
		);
		expect(status).toBe(0);
		expect(stdout.includes("kind: NetworkPolicy")).toBe(isProtected);
	});

	test.each(["ui", "playground", "code", "airside", "admin", "docs"])(
		"%s does not receive the release's credentials",
		(component) => {
			const frontend = render(SECRETS)("Deployment", `-${component}`);
			expect(frontend).not.toContain("secretRef:");
			for (const key of ["DATABASE_URL", "AUTH_SECRET", "REDIS_PASSWORD"]) {
				expect(frontend).not.toContain(key);
			}
		},
	);
});
