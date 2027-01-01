import { createAPIPage } from "fumadocs-openapi/ui";

import { AIRSIDE_DOCUMENT, airsideOpenapi } from "@/lib/airside-openapi";
import { openapi } from "@/lib/source";

import client from "./api-page.client";

import type { ComponentProps } from "react";

const GatewayAPIPage = createAPIPage(openapi, {
	client,
});

// No playground: an Airside key can change live listings, and requests from here
// would go through the docs server.
const AirsideAPIPage = createAPIPage(airsideOpenapi, {
	client,
	playground: { enabled: false },
});

export function APIPage(props: ComponentProps<typeof GatewayAPIPage>) {
	return props.document === AIRSIDE_DOCUMENT ? (
		<AirsideAPIPage {...props} />
	) : (
		<GatewayAPIPage {...props} />
	);
}
