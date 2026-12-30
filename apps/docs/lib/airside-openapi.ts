import { createOpenAPI } from "fumadocs-openapi/server";

import document from "../airside-openapi.json";

import type { Document } from "fumadocs-openapi";

export const AIRSIDE_DOCUMENT = "./airside-openapi.json";

export const airsideOpenapi = createOpenAPI({
	input: () => ({ [AIRSIDE_DOCUMENT]: document as unknown as Document }),
});
