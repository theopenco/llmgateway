// Turns zod schemas of the compiled TypeScript into the rules gateway.zod runs.
//
//   import { exportSchemas } from "../zod/export.mjs";
//   writeFileSync("src/x_schema.blood", exportSchemas({ namespace: "gateway.x_schema", by: "golden/x/schema.mjs",
//     schemas: { BODY: bodySchema }, functions: { trimmed: (source) => source.includes("trim()") } }));
//
// What only code can decide (refine, superRefine, transform) becomes a name: `functions` has, per name, the function itself or
// a test on its source. Blood answers for these names (gateway.zod.Hooks). Anything this file does not know is an error, so
// nothing is left out silently.

const NOT_SENT = Symbol("not sent");

/** The sentence a schema or check was given, whatever the issue is. */
function sentence(definition) {
	if (typeof definition.error !== "function") {
		return undefined;
	}
	const said = [
		{ code: "invalid_type", input: 1, expected: "string" },
		{ code: "custom", input: undefined },
	].map((issue) => {
		const result = definition.error(issue);
		return typeof result === "string" ? result : result?.message;
	});
	if (said[0] !== said[1]) {
		throw new Error(
			`an error map that looks at the issue: ${definition.error}`,
		);
	}
	return said[0];
}

export function rulesOf(schema, functions = {}) {
	const nodes = [];
	const places = new Map();

	function nameOf(code, what) {
		for (const [name, test] of Object.entries(functions)) {
			if (
				test === code ||
				(typeof test === "function" && test !== code && test.length === 1
					? test(String(code)) === true
					: false)
			) {
				return name;
			}
		}
		throw new Error(`no name for a ${what}: ${code}`);
	}

	const literal = (value) => {
		if (value === undefined) {
			return NOT_SENT;
		}
		if (value !== null && !/^(string|number|boolean)$/.test(typeof value)) {
			throw new Error(`a literal of type ${typeof value}`);
		}
		return value;
	};

	function check(item) {
		const definition = item._zod.def;
		const more = {};
		const say = sentence(definition);
		if (say !== undefined) {
			more.say = say;
		}
		if (definition.abort) {
			more.abort = true;
		}
		switch (definition.check) {
			case "min_length":
				return { c: "min", n: definition.minimum, ...more };
			case "max_length":
				return { c: "max", n: definition.maximum, ...more };
			case "length_equals":
				return { c: "length", n: definition.length, ...more };
			case "greater_than":
				return {
					c: definition.inclusive ? "least" : "above",
					n: definition.value,
					...more,
				};
			case "less_than":
				return {
					c: definition.inclusive ? "most" : "below",
					n: definition.value,
					...more,
				};
			case "number_format":
				if (definition.format !== "safeint") {
					throw new Error(`a number format: ${definition.format}`);
				}
				return { c: "int", ...more };
			case "string_format": {
				if (definition.format === "starts_with") {
					return { c: "prefix", text: definition.prefix, ...more };
				}
				if (definition.format === "ends_with") {
					return { c: "suffix", text: definition.suffix, ...more };
				}
				if (definition.format === "includes") {
					return { c: "includes", text: definition.includes, ...more };
				}
				if (definition.format === "url") {
					if (
						definition.normalize ||
						definition.hostname ||
						definition.protocol
					) {
						throw new Error("a URL with rules of its own");
					}
					return { c: "url", ...more };
				}
				if (!definition.pattern) {
					throw new Error(
						`a text format without a pattern: ${definition.format}`,
					);
				}
				const { source, flags } = definition.pattern;
				if (/[^i]/.test(flags)) {
					throw new Error(`a pattern with flags: ${definition.pattern}`);
				}
				return {
					c: "pattern",
					format: definition.format,
					text: flags === "i" ? `(?i)${source}` : source,
					shown: String(definition.pattern),
					...more,
				};
			}
			case "overwrite": {
				const code = String(definition.tx);
				for (const [name, call] of [
					["trim", ".trim()"],
					["lower", ".toLowerCase()"],
				]) {
					if (code.endsWith(call)) {
						return { c: "edit", text: name, ...more };
					}
				}
				throw new Error(`a text edit: ${code}`);
			}
			case "custom":
				if (definition.fn) {
					return {
						c: "refine",
						text: nameOf(definition.fn, "refine"),
						...(definition.path?.length ? { path: definition.path } : {}),
						...(definition.when ? { when: true } : {}),
						...(definition.params
							? { params: JSON.stringify(definition.params) }
							: {}),
						...more,
					};
				}
				return {
					c: "inspect",
					text: nameOf(item._zod.check, "superRefine"),
					...more,
				};
			default:
				throw new Error(`a check: ${definition.check}`);
		}
	}

	function node(schema) {
		const known = places.get(schema);
		if (known !== undefined) {
			return known;
		}
		const place = nodes.length;
		places.set(schema, place);
		nodes.push(null);
		const definition = schema._zod.def;
		const rule = kind(schema, definition);
		const checks = [
			...(schema._zod.traits.has("$ZodCheck") ? [schema] : []),
			...(definition.checks ?? []),
		].map(check);
		const say = sentence(definition);
		nodes[place] = {
			...rule,
			...(checks.length ? { checks } : {}),
			...(say === undefined ? {} : { say }),
			...(schema._zod.optin
				? { in: schema._zod.optin === "defaulted" ? 2 : 1 }
				: {}),
			...(schema._zod.optout ? { out: 1 } : {}),
		};
		return place;
	}

	function kind(schema, definition) {
		const coerced = definition.coerce ? { coerce: true } : {};
		switch (definition.type) {
			case "string":
			case "number":
			case "boolean":
				return { is: definition.type, ...coerced };
			case "null":
			case "undefined":
			case "never":
				return { is: definition.type };
			case "any":
			case "unknown":
			case "custom":
				return { is: "any" };
			case "literal":
			case "enum": {
				const values = (
					definition.type === "literal"
						? definition.values
						: Object.entries(definition.entries)
								.filter(
									([key]) =>
										typeof definition.entries[definition.entries[key]] !==
										"number",
								)
								.map(([, value]) => value)
				).map(literal);
				if (values.includes(NOT_SENT)) {
					throw new Error("a literal that is undefined");
				}
				return { is: "values", values };
			}
			case "array":
				return { is: "array", of: [node(definition.element)] };
			case "tuple":
				return {
					is: "tuple",
					of: definition.items.map(node),
					...(definition.rest ? { rest: node(definition.rest) } : {}),
				};
			case "record": {
				if (definition.mode === "loose" || definition.partial) {
					throw new Error("a record that is loose or partial");
				}
				const { values } = definition.keyType._zod;
				return {
					is: "record",
					of: [node(definition.keyType), node(definition.valueType)],
					...(values ? { values: [...values].map(String) } : {}),
				};
			}
			case "object": {
				const names = Object.keys(definition.shape);
				return {
					is: "object",
					names,
					of: names.map((name) => node(definition.shape[name])),
					...(definition.catchall ? { rest: node(definition.catchall) } : {}),
				};
			}
			case "union": {
				const of = definition.options.map(node);
				if (!definition.discriminator) {
					if (definition.inclusive === false) {
						throw new Error("an exclusive union");
					}
					return { is: "union", of };
				}
				if (definition.unionFallback) {
					throw new Error("a discriminated union that falls back");
				}
				const claims = definition.options.flatMap((option, at) =>
					[...option._zod.propValues[definition.discriminator]].map((value) => [
						literal(value),
						at,
					]),
				);
				const sent = claims.filter(([value]) => value !== NOT_SENT);
				const absent = claims.filter(([value]) => value === NOT_SENT);
				return {
					is: "choice",
					of,
					text: definition.discriminator,
					values: sent.map(([value]) => value),
					takes: sent.map(([, at]) => at),
					// The one option a missing key leads to.
					...(absent.length === 1
						? {
								absent: absent[0][1],
								// Where `undefined` stands among the options an issue lists.
								listed: claims.indexOf(absent[0]),
							}
						: {}),
				};
			}
			case "intersection":
				return {
					is: "both",
					of: [node(definition.left), node(definition.right)],
				};
			case "optional":
				return {
					is: "optional",
					of: [node(definition.innerType)],
				};
			case "nullable":
			case "nonoptional":
			case "readonly":
				return { is: definition.type, of: [node(definition.innerType)] };
			case "default":
			case "prefault":
				return {
					is: definition.type,
					of: [node(definition.innerType)],
					...(definition.defaultValue === undefined
						? {}
						: { value: definition.defaultValue }),
				};
			case "catch": {
				const value = definition.catchValue({
					error: { issues: [] },
					input: undefined,
					issues: [],
				});
				return {
					is: "catch",
					of: [node(definition.innerType)],
					...(value === undefined ? {} : { value }),
				};
			}
			case "pipe":
				return {
					is: "pipe",
					of: [node(definition.in), node(definition.out)],
				};
			case "transform":
				return {
					is: "transform",
					text: nameOf(definition.transform, "transform"),
				};
			case "lazy":
				return { is: "lazy", of: [node(schema._zod.innerType)] };
			default:
				throw new Error(`a schema: ${definition.type}`);
		}
	}

	const root = node(schema);
	return { root, nodes };
}

/** The source of a Blood module with a text per schema. */
export function exportSchemas({ namespace, by, schemas, functions }) {
	const texts = Object.entries(schemas).map(([name, schema]) => {
		const text = JSON.stringify(rulesOf(schema, functions));
		let fence = "#";
		while (text.includes(`"${fence}`)) {
			fence += "#";
		}
		return `pub const ${name}: str = r${fence}"${text}"${fence}\n`;
	});
	return `/// Written by ${by} from the TypeScript gateway's zod schemas, for gateway.zod. Do not edit.
namespace ${namespace}

${texts.join("\n")}`;
}
