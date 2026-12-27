/**
 * What the tools of the MCP server say about models, and the rules of their input: found out by asking the compiled handler.
 * Only its lookups in Redis and Postgres are made up.
 */
import { registerHooks } from "node:module";

import { rulesOf } from "../../golden/zod/export.mjs";

const { CODING_AGENTS } = await import(
	new URL("../../../../packages/shared/dist/coding-agents.js", import.meta.url)
		.href
);

const STUBS = {
	"lib/cached-queries.js": [
		"findApiKeyByToken",
		"findOrganizationById",
		"findProjectById",
	],
	"lib/api-key-usage-limits.js": [
		"assertApiKeyWithinUsageLimits",
		"assertMemberProjectAccess",
		"assertMemberWithinBudget",
		"assertProjectWithinBudget",
	],
	"lib/gateway-read-access.js": ["getAuthenticatedReadAccess"],
	"lib/compliance.js": ["isZeroDataRetentionEnabled"],
	"lib/shared-sessions.js": [
		"hasConfirmedProjectAccess",
		"resolveSharedSessionsAccess",
	],
	"@llmgateway/shared-sessions": [
		"getSharedSession",
		"listRecentSharedSessions",
	],
};
/** What the stubs do. Golden generators change it. */
export const stubs = {
	findApiKeyByToken: () => ({ id: "key", status: "active", projectId: "p" }),
	findProjectById: () => ({ id: "p", organizationId: "o" }),
	assertApiKeyWithinUsageLimits: () => {},
	assertMemberProjectAccess: () => {},
	assertMemberWithinBudget: () => {},
	assertProjectWithinBudget: () => {},
	getAuthenticatedReadAccess: () => {},
	isZeroDataRetentionEnabled: () => false,
	hasConfirmedProjectAccess: () => true,
};
globalThis.mcpStubs = stubs;

let sdk;
const hooks = registerHooks({
	resolve(specifier, context, next) {
		const found = next(specifier, context);
		if (!context.parentURL?.includes("/apps/gateway/dist/mcp/")) {
			return found;
		}
		if (specifier === "@modelcontextprotocol/sdk/server/mcp.js") {
			sdk = found.url;
		}
		const names = Object.entries(STUBS).find(([end]) =>
			specifier.endsWith(end),
		)?.[1];
		if (!names) {
			return found;
		}
		const source = [
			`export * from ${JSON.stringify(found.url)};`,
			...names.map(
				(name) =>
					`export const ${name} = (...given) => globalThis.mcpStubs.${name}?.(...given);`,
			),
		].join("\n");
		return {
			url: `data:text/javascript,${encodeURIComponent(source)}`,
			shortCircuit: true,
		};
	},
});
export const { mcpHandler } = await import(
	new URL("../../../gateway/dist/mcp/mcp.js", import.meta.url).href
);
const { McpServer } = await import(sdk);
hooks.deregister();

/** The schemas of every tool of the server that answered last. */
export let registered;
const connect = McpServer.prototype.connect;
McpServer.prototype.connect = async function (...given) {
	registered = this._registeredTools;
	return await connect.apply(this, given);
};

const { Hono } = await import(
	new URL("../../../gateway/node_modules/hono/dist/index.js", import.meta.url)
		.href
);
const app = new Hono();
app.all("/mcp", mcpHandler);

export const STREAMABLE = {
	accept: "application/json, text/event-stream",
	"content-type": "application/json",
};
export const LEGACY = {
	accept: "application/json",
	"content-type": "application/json",
};

export async function send(headers, body, method = "POST", key = "key") {
	return await app.request("http://gw.example/mcp", {
		method,
		headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
		body:
			body === undefined || typeof body === "string"
				? body
				: JSON.stringify(body),
	});
}

async function ask(headers, method, params) {
	const response = await send(headers, {
		jsonrpc: "2.0",
		id: 1,
		method,
		params,
	});
	const text = await response.text();
	const { result } = JSON.parse(text);
	if (!result) {
		throw new Error(`${method}: ${text}`);
	}
	return result;
}
const call = async (name, args) =>
	(await ask(STREAMABLE, "tools/call", { name, arguments: args })).content;

function restore(name, value) {
	if (value === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = value;
	}
}

/** The list of tools as text, in two parts: the description of one tool depends on the server and on the organization. */
async function describeTools() {
	const SPLIT = "generate-nano-banana";
	const listed = async (headers) => {
		const result = await ask(headers, "tools/list");
		const { description } = result.tools.find(({ name }) => name === SPLIT);
		const parts = JSON.stringify(result).split(JSON.stringify(description));
		if (parts.length !== 2) {
			throw new Error("the description of a tool stands in the list twice");
		}
		return { parts, description };
	};
	const { UPLOAD_DIR } = process.env;
	delete process.env.UPLOAD_DIR;
	const streamable = await listed(STREAMABLE);
	const legacy = await listed(LEGACY);
	process.env.UPLOAD_DIR = "/tmp/uploads";
	const saving = await listed(STREAMABLE);
	stubs.isZeroDataRetentionEnabled = () => true;
	const keepsNothing = await listed(STREAMABLE);
	stubs.isZeroDataRetentionEnabled = () => false;
	restore("UPLOAD_DIR", UPLOAD_DIR);
	return {
		streamable: streamable.parts,
		legacy: legacy.parts,
		described: {
			plain: streamable.description,
			saving: saving.description,
			keepsNothing: keepsNothing.description,
		},
	};
}

/** The model a tool asks for whose input names none. */
async function modelOf(tool) {
	const { fetch } = globalThis;
	const { MCP_GATEWAY_URL } = process.env;
	process.env.MCP_GATEWAY_URL = "https://gateway.example";
	let model;
	globalThis.fetch = async (_url, { body }) => {
		({ model } = JSON.parse(body));
		return Response.json({ choices: [] });
	};
	try {
		await call(tool, { prompt: "x" });
	} finally {
		globalThis.fetch = fetch;
		restore("MCP_GATEWAY_URL", MCP_GATEWAY_URL);
	}
	if (!model) {
		throw new Error(`${tool} asked for no model`);
	}
	return model;
}

const DATA = /^<!--STRUCTURED_DATA:(.*)-->$/s;

/** Every model as `list-models` tells about it: its text, its data, and when all its providers are gone or on their way out. */
async function describeModels(models) {
	const [{ text }, { text: data }] = await call("list-models", {
		include_deactivated: true,
		limit: models.length,
	});
	const listed = JSON.parse(DATA.exec(data)[1]).data;
	const texts = new Map(
		text
			.split(/(?=^\*\*)|^## .*\n\n/m)
			.slice(1)
			.filter(Boolean)
			.map((part) => [/^\*\*(.*?)\*\*/.exec(part)[1], part]),
	);
	const latest = (providers, field) => {
		const times = providers.map((provider) => provider[field]?.getTime());
		return times.every(Boolean) ? Math.max(0, ...times) : undefined;
	};
	const described = models.map(({ id, providers }, index) => {
		if (listed[index].id !== id || !texts.has(id)) {
			throw new Error(`list-models tells nothing about ${id}`);
		}
		return {
			family: listed[index].family,
			text: texts.get(id),
			data: JSON.stringify(listed[index]),
			goneAtMs: latest(providers, "deactivatedAt"),
			oldAtMs: latest(providers, "deprecatedAt"),
		};
	});
	return described;
}

/** Every letter beyond ASCII that `method` turns into another one, followed by that: a heading says the name of a family as JavaScript would. */
function letters(method) {
	const pairs = [];
	for (let code = 128; code < 0x20000; code++) {
		if (code < 0xd800 || code > 0xdfff) {
			const letter = String.fromCodePoint(code);
			if (letter[method]() !== letter) {
				pairs.push(letter, letter[method]());
			}
		}
	}
	return pairs;
}

export async function describeMcp(models) {
	const [images, imageData] = await call("list-image-models", {});
	return {
		tools: await describeTools(),
		inputs: Object.fromEntries(
			Object.entries(registered).map(([name, { inputSchema }]) => [
				name,
				JSON.stringify(rulesOf(inputSchema)),
			]),
		),
		imageModel: await modelOf("generate-nano-banana"),
		images: [images.text, imageData.text],
		models: await describeModels(models),
		lowered: letters("toLowerCase"),
		raised: letters("toUpperCase"),
		agents: CODING_AGENTS.flatMap(({ id, label }) => [id, label]),
	};
}
