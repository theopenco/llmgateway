import { ArrowRight, MapPin } from "lucide-react";
import Link from "next/link";

import {
	EU_ENDPOINT_BASE_URL,
	EU_ENDPOINT_CLAIM,
	EU_ENDPOINT_HOST,
} from "@/lib/eu-endpoint";

export function euEndpointSnippet(modelId?: string): string {
	const client = [
		'import OpenAI from "openai";',
		"",
		"const client = new OpenAI({",
		`  baseURL: "${EU_ENDPOINT_BASE_URL}",`,
		"  apiKey: process.env.LLM_GATEWAY_API_KEY,",
		"});",
	];
	if (!modelId) {
		return client.join("\n");
	}
	return [
		...client,
		"",
		"const completion = await client.chat.completions.create({",
		`  model: ${JSON.stringify(modelId)},`,
		'  messages: [{ role: "user", content: "Hello" }],',
		"});",
	].join("\n");
}

/** Only render behind `isEuEndpointEnabled()`. */
export function EuEndpointCallout({ modelId }: { modelId?: string }) {
	return (
		<div className="rounded-lg border border-blue-500/30 bg-blue-500/5 p-4">
			<p className="flex items-center gap-2 font-semibold">
				<MapPin className="h-4 w-4 text-blue-600 dark:text-blue-400" />
				Available on {EU_ENDPOINT_HOST}
			</p>
			<p className="mt-2 text-sm text-muted-foreground">{EU_ENDPOINT_CLAIM}</p>
			<pre className="mt-3 overflow-x-auto rounded-md border bg-card p-3 text-xs">
				<code>{euEndpointSnippet(modelId)}</code>
			</pre>
			<Link
				href="/eu"
				className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-blue-700 hover:underline dark:text-blue-300"
			>
				How the EU endpoint works
				<ArrowRight className="h-3.5 w-3.5" />
			</Link>
		</div>
	);
}
