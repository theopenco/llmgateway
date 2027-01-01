import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createOpenAPI } from "fumadocs-openapi/server";
import { generateFiles } from "fumadocs-openapi";
import { rimraf } from "rimraf";

const references = [
	{ spec: "./openapi.json", out: "./content/(gateway)/(api)" },
	{ spec: "./airside-openapi.json", out: "./content/(airside)/(api)" },
];

/** The public Airside API, cut out of the platform API's document. */
async function writeAirsideSpec() {
	const { info, components, ...document } = JSON.parse(
		await readFile("../api/openapi.json", "utf8"),
	);
	const paths = Object.fromEntries(
		Object.entries(document.paths).filter(([path]) =>
			path.startsWith("/v1/airside/"),
		),
	);
	const { airsideApiKey } = components.securitySchemes;
	const spec = {
		...document,
		info: {
			...info,
			title: "Airside API",
			description: "What a carrier does in Airside, over HTTP.",
		},
		servers: [{ url: "https://internal.llmgateway.io" }],
		paths,
		components: { ...components, securitySchemes: { airsideApiKey } },
	};
	await writeFile("./airside-openapi.json", JSON.stringify(spec, null, 2));
}

function describeOperation(spec, path, method) {
	const operation = spec.paths?.[path]?.[method];
	const base = (operation?.description || operation?.summary || "")
		.replace(/\s+/g, " ")
		.trim();
	const sentence = base && !/[.!?]$/.test(base) ? `${base}.` : base;
	const suffix = `API reference for ${method.toUpperCase()} ${path}: request parameters, response schema and code samples.`;
	const combined = sentence ? `${sentence} ${suffix}` : suffix;
	if (combined.length <= 160) {
		return combined;
	}
	const sentences = sentence.split(/(?<=[.!?])\s+/);
	let fitted = sentences[0];
	for (const next of sentences.slice(1)) {
		if (`${fitted} ${next}`.length > 160) {
			break;
		}
		fitted = `${fitted} ${next}`;
	}
	if (fitted.length > 160) {
		const cut = fitted.slice(0, 157);
		const at = cut.lastIndexOf(" ");
		fitted = `${(at > 0 ? cut.slice(0, at) : cut).replace(/[\s,;:.]+$/, "")}...`;
	}
	return fitted;
}

async function addDescriptionsFromOpenApi({ spec: specPath, out }) {
	const spec = JSON.parse(await readFile(specPath, "utf8"));
	const entries = await readdir(out);
	for (const entry of entries) {
		if (!entry.endsWith(".mdx") || entry === "index.mdx") {
			continue;
		}
		const filePath = join(out, entry);
		const source = await readFile(filePath, "utf8");
		const match = source.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
		if (!match) {
			continue;
		}
		const [, frontmatter, body] = match;
		const operationMatch = body.match(
			/operations=\{\[\{"path":"([^"]+)","method":"([a-z]+)"\}\]\}/,
		);
		if (!operationMatch) {
			continue;
		}
		const description = describeOperation(
			spec,
			operationMatch[1],
			operationMatch[2],
		);
		if (!description) {
			continue;
		}
		let inDescription = false;
		const lines = frontmatter.split("\n").filter((line) => {
			if (line.startsWith("description:")) {
				inDescription = true;
				return false;
			}
			if (inDescription && /^\s/.test(line)) {
				return false;
			}
			inDescription = false;
			return true;
		});
		const titleIndex = lines.findIndex((line) => line.startsWith("title:"));
		lines.splice(
			titleIndex + 1,
			0,
			`description: ${JSON.stringify(description)}`,
		);
		await writeFile(filePath, `---\n${lines.join("\n")}\n---\n${body}`);
	}
}

async function generate() {
	await cp("../gateway/openapi.json", "./openapi.json");
	await writeAirsideSpec();

	for (const reference of references) {
		await rimraf(reference.out, {
			filter(v) {
				return !v.endsWith("index.mdx") && !v.endsWith("meta.json");
			},
		});
		await generateFiles({
			input: createOpenAPI({
				input: [reference.spec],
				proxyUrl: "/api/proxy",
			}),
			output: reference.out,
			includeDescription: true,
		});
		await addDescriptionsFromOpenApi(reference);
	}
}

void generate();
