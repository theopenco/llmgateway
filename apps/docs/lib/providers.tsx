"use client";

import { useEffect } from "react";

import { disablePostHog, initPostHog } from "@llmgateway/shared/posthog-lazy";

import { useConfig } from "./context";

import type { ReactNode } from "react";

export function PostHogProvider({ children }: { children: ReactNode }) {
	const config = useConfig();

	useEffect(() => {
		if (!config.isLoaded) {
			return;
		}
		if (!config.posthogKey || config.hasError) {
			disablePostHog();
			return;
		}
		const key = config.posthogKey;
		const host = config.posthogHost;
		const init = () => {
			initPostHog(
				key,
				{
					api_host: host,
					defaults: "2025-05-24",
					capture_pageview: "history_change",
					autocapture: true,
					// The project runs no surveys, but posthog-js still downloads
					// surveys.js unless they are disabled here.
					disable_surveys: true,
				},
				(ph) => {
					ph.register({
						app_section: "docs",
					});
				},
			).catch((error) => {
				// eslint-disable-next-line no-console
				console.error("Failed to initialize PostHog", error);
				disablePostHog();
			});
		};
		// Calls made before init() wait in a queue, so the idle deferral is
		// bounded: a busy main thread must not hold analytics back for long.
		if (typeof requestIdleCallback !== "undefined") {
			const id = requestIdleCallback(init, { timeout: 800 });
			return () => cancelIdleCallback(id);
		}
		const timer = setTimeout(init, 300);
		return () => clearTimeout(timer);
	}, [config.isLoaded, config.posthogKey, config.posthogHost, config.hasError]);

	return children;
}
