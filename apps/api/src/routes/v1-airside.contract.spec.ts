import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AIRSIDE_ERRORS } from "@/lib/airside-errors.js";
import { v1Airside } from "@/routes/v1-airside.js";

/**
 * The public contract. A changed snapshot changes what providers built on:
 * adding is fine, renaming or removing breaks them.
 */
const { paths } = v1Airside.getOpenAPIDocument({
	openapi: "3.0.0",
	info: { title: "Airside API", version: "1" },
});

type Operation = Record<string, unknown> & {
	responses: Record<string, unknown>;
};

const operations = Object.entries(paths).flatMap(([path, methods]) =>
	Object.entries(methods as Record<string, Operation>).map(
		([method, operation]) => ({
			name: `${method.toUpperCase()} ${path}`,
			operation,
		}),
	),
);

const isSuccess = ([status]: [string, unknown]) => status.startsWith("2");
interface Schema {
	type?: string;
	nullable?: boolean;
	properties?: Record<string, Schema>;
	required?: string[];
	items?: Schema;
	[rule: string]: unknown;
}

/** One line per field: its path, type and rules, without the prose. */
function lines(schema: Schema, path: string): string[] {
	const {
		type,
		nullable,
		properties,
		required = [],
		items,
		description: _description,
		example: _example,
		...rules
	} = schema;
	const kind = `${type ?? "any"}${nullable ? " | null" : ""}`;
	const extra =
		Object.keys(rules).length > 0 ? ` ${JSON.stringify(rules)}` : "";
	return [
		`${path}: ${kind}${extra}`,
		...Object.entries(properties ?? {}).flatMap(([name, field]) =>
			lines(field, `${path}.${name}${required.includes(name) ? "" : "?"}`),
		),
		...(items ? lines(items, `${path}[]`) : []),
	];
}

interface Body {
	content?: Record<string, { schema: Schema }>;
}

const bodyLines = (body: Body | undefined, path: string) =>
	Object.entries(body?.content ?? {}).flatMap(([type, { schema }]) =>
		lines(schema, `${path} ${type}`),
	);

function contractOf(operation: Operation): string[] {
	const parameters = (operation.parameters ?? []) as {
		in: string;
		name: string;
		required?: boolean;
		schema: Schema;
	}[];
	return [
		`${String(operation.operationId)} (${String(operation["x-access-level"])})`,
		...parameters.flatMap((parameter) =>
			lines(
				parameter.schema,
				`${parameter.in} ${parameter.name}${parameter.required ? "" : "?"}`,
			),
		),
		...bodyLines(operation.requestBody as Body | undefined, "body"),
		...Object.entries(operation.responses)
			.filter(isSuccess)
			.flatMap(([status, body]) => bodyLines(body as Body, status)),
	];
}

const refusalsOf = ({ responses }: Operation) =>
	Object.entries(responses)
		.filter((response) => !isSuccess(response))
		.flatMap(([status, body]) => bodyLines(body as Body, status));

const fieldName = (line: string) =>
	/^[^:]*?([\w-]+)[?[\]]*: /.exec(line)?.[1] ?? "";

describe("the contract of the public Airside API", () => {
	it.each(operations)("$name", ({ operation }) => {
		expect(contractOf(operation).join("\n")).toMatchSnapshot();
	});

	it("offers these operations and no other", () => {
		expect(operations.map(({ name }) => name).sort()).toMatchSnapshot();
	});

	it("refuses in one shape", () => {
		const [first, ...others] = operations.map(({ operation }) =>
			refusalsOf(operation),
		);
		expect(first.join("\n")).toMatchSnapshot();
		for (const other of others) {
			expect(other).toEqual(first);
		}
	});

	it("writes money as strings and calls a model one name", () => {
		const all = operations.flatMap(({ operation }) => contractOf(operation));
		const money = all.filter((line) =>
			/(PerMillion|Amount)$|^perRequest$/.test(fieldName(line)),
		);
		expect(money.length).toBeGreaterThan(0);
		for (const line of money) {
			expect(line).toMatch(/: string/);
		}
		const names = new Set(all.map(fieldName));
		for (const other of [
			"cost",
			"price",
			"modelName",
			"usedModel",
			"mapping",
			"days",
			"windowHours",
		]) {
			expect(names.has(other), other).toBe(false);
		}
	});

	it("keeps its reason codes and lists them all in the docs", () => {
		expect(AIRSIDE_ERRORS).toMatchSnapshot();
		const page = readFileSync(
			fileURLToPath(
				new URL(
					"../../../docs/content/(airside)/features/airside-api.mdx",
					import.meta.url,
				),
			),
			"utf8",
		);
		const listed = Object.fromEntries(
			[...page.matchAll(/^\| (\d{3}) +\| `([a-z_]+)` +\|/gm)].map(
				([, status, code]) => [code, Number(status)],
			),
		);
		expect(listed).toEqual(AIRSIDE_ERRORS);
	});
});
