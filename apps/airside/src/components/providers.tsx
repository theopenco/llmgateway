"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { ThemeProvider } from "next-themes";
import posthog from "posthog-js";
import { useEffect, useState } from "react";

import { Toaster } from "@/components/ui/sonner";
import { useAuthClient } from "@/lib/auth-client";
import { AppConfigProvider, useAppConfig } from "@/lib/config";

import { EmailVerificationDialog } from "@llmgateway/shared/components";
import { withCleanAddresses } from "@llmgateway/shared/posthog-page-address";

import type { AppConfig } from "@/lib/config-server";
import type { ReactNode } from "react";

const US_POSTHOG_HOST = "https://us.i.posthog.com";

interface ProvidersProps {
	children: ReactNode;
	config: AppConfig;
}

function VerifyEmailDialog() {
	const { apiUrl } = useAppConfig();
	return (
		<EmailVerificationDialog authClient={useAuthClient()} apiUrl={apiUrl} />
	);
}

export function Providers({ children, config }: ProvidersProps) {
	useEffect(() => {
		if (!config.posthogKey) {
			return;
		}
		const host = config.posthogHost ?? US_POSTHOG_HOST;
		const proxied =
			new URL(host).hostname === new URL(US_POSTHOG_HOST).hostname;
		posthog.init(
			config.posthogKey,
			withCleanAddresses({
				// The /ingest rewrites in next.config.ts proxy US PostHog through our
				// own origin so ad blockers don't drop pageviews; any other
				// configured host is called directly.
				api_host: proxied ? "/ingest" : host,
				ui_host: host.replace(".i.posthog.com", ".posthog.com"),
				capture_pageview: "history_change",
				autocapture: false,
				disable_session_recording: true,
				// The project runs no surveys, but posthog-js still downloads
				// surveys.js unless they are disabled here.
				disable_surveys: true,
				person_profiles: "identified_only",
			}),
		);
	}, [config.posthogKey, config.posthogHost]);
	// useState, not useMemo: React may discard a useMemo cache, which would
	// silently swap in a fresh QueryClient and drop the whole query cache.
	const [queryClient] = useState(
		() =>
			new QueryClient({
				defaultOptions: {
					queries: {
						refetchOnWindowFocus: false,
						staleTime: 5 * 60 * 1000,
						retry: false,
					},
				},
			}),
	);

	return (
		<AppConfigProvider config={config}>
			<ThemeProvider
				attribute="class"
				defaultTheme="system"
				enableSystem
				storageKey="theme"
			>
				<QueryClientProvider client={queryClient}>
					{children}
					{process.env.NODE_ENV === "development" && (
						<ReactQueryDevtools buttonPosition="top-right" />
					)}
				</QueryClientProvider>
				<VerifyEmailDialog />
				<Toaster />
			</ThemeProvider>
		</AppConfigProvider>
	);
}
