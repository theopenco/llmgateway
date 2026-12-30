import localFont from "next/font/local";
import { cookies } from "next/headers";

import { AdminShell } from "@/components/admin-shell";
import { AdminRoleProvider } from "@/lib/admin-role-context";
import { getConfig } from "@/lib/config-server";
import { getSessionAdminRole } from "@/lib/get-admin-role";
import { Providers } from "@/lib/providers";
import { hasSessionCookie } from "@/lib/session-cookie";

import {
	MODEL_VIEW_COOKIE_NAME,
	parseModelView,
} from "@llmgateway/shared/model-view";
import { ModelViewProvider } from "@llmgateway/shared/model-view-client";

import "./globals.css";

import type { Metadata } from "next";
import type { ReactNode } from "react";

const inter = localFont({
	variable: "--font-inter",
	src: "../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
	weight: "100 900",
	display: "swap",
});

const geistMono = localFont({
	// globals.css maps the Tailwind token: --font-mono: var(--font-geist-mono).
	// Registering the font under --font-mono directly would leave that theme
	// mapping dangling and every `font-mono` element falls back to sans.
	variable: "--font-geist-mono",
	src: "../../node_modules/@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2",
	weight: "100 900",
	display: "swap",
});

const plusJakarta = localFont({
	variable: "--font-display",
	src: "../../node_modules/@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2",
	weight: "200 800",
	display: "swap",
});

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	metadataBase: new URL("https://admin.llmgateway.io"),
	title: "LLM Gateway Admin",
	description: "Admin dashboard for LLM Gateway.",
	icons: {
		icon: "/favicon/favicon.ico?v=2",
	},
	robots: {
		index: false,
		follow: false,
	},
};

export default async function RootLayout({
	children,
}: {
	children: ReactNode;
}) {
	const config = getConfig();
	const signedIn = await hasSessionCookie();
	const adminRole = signedIn ? await getSessionAdminRole() : null;
	const cookieStore = await cookies();
	const defaultSidebarOpen =
		cookieStore.get("sidebar_state")?.value !== "false";

	return (
		<html
			lang="en"
			className={`${inter.variable} ${geistMono.variable} ${plusJakarta.variable}`}
			suppressHydrationWarning
		>
			<body className="antialiased">
				<Providers config={config}>
					<AdminRoleProvider role={adminRole}>
						<AdminShell
							signedIn={signedIn}
							defaultSidebarOpen={defaultSidebarOpen}
						>
							<ModelViewProvider
								initialView={parseModelView(
									cookieStore.get(MODEL_VIEW_COOKIE_NAME)?.value,
								)}
							>
								{children}
							</ModelViewProvider>
						</AdminShell>
					</AdminRoleProvider>
				</Providers>
			</body>
		</html>
	);
}
