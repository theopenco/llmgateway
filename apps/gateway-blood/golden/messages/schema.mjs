// Writes the schema of /v1/messages for gateway.zod, which words what is wrong with a body.
import { writeFileSync } from "node:fs";

import { exportSchemas } from "../zod/export.mjs";
import { anthropic } from "./route.mjs";

const { route } = anthropic.openAPIRegistry.definitions.find(
	({ type }) => type === "route",
);
writeFileSync(
	new URL("../../src/messages_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.messages_rules",
		by: "golden/messages/schema.mjs",
		schemas: { BODY: route.request.body.content["application/json"].schema },
		functions: {
			"unknown block": (source) => source.includes("KNOWN_CONTENT_BLOCK_TYPES"),
			"own choice": (source) => source.includes("isAnthropicToolChoice"),
		},
	}),
);
process.exit(0);
