"use client";

import dynamic from "next/dynamic";

// The markdown stack behind these components (streamdown's unified pipeline,
// KaTeX and its CSS, shiki) only renders once a conversation has messages;
// loading it on demand keeps it out of the chat entry bundle. Server-rendered
// routes such as /share still render it during SSR (ssr stays on).
export const Response = dynamic(() =>
	import("@/components/ai-elements/response").then((m) => m.Response),
);

export const Reasoning = dynamic(() =>
	import("@/components/ai-elements/reasoning").then((m) => m.Reasoning),
);

export const ReasoningTrigger = dynamic(() =>
	import("@/components/ai-elements/reasoning").then((m) => m.ReasoningTrigger),
);

export const ReasoningContent = dynamic(() =>
	import("@/components/ai-elements/reasoning").then((m) => m.ReasoningContent),
);

/** Warm the chunk after hydration so the first message never waits for it. */
export function preloadResponse() {
	void import("@/components/ai-elements/response");
	void import("@/components/ai-elements/reasoning");
}
