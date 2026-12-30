export interface AppConfig {
	hosted: boolean;
	apiUrl: string;
	apiBackendUrl: string;
	uiUrl: string;
	playgroundUrl: string;
	devpassUrl: string;
	docsUrl: string;
	githubUrl: string;
	discordUrl: string;
	githubAuth: boolean;
	googleAuth: boolean;
	posthogKey?: string;
	posthogHost?: string;
	airsideApiBaseUrl: string;
}

export function getConfig(): AppConfig {
	const apiUrl = process.env.API_URL ?? "http://localhost:4002";
	const posthogHost = process.env.POSTHOG_HOST || undefined;
	if (posthogHost !== undefined) {
		const url = new URL(posthogHost);
		const localDevelopment =
			process.env.NODE_ENV === "development" &&
			["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		if (
			url.protocol !== "https:" &&
			!(url.protocol === "http:" && localDevelopment)
		) {
			throw new Error(
				"POSTHOG_HOST must use HTTPS, except for local HTTP during development.",
			);
		}
	}
	return {
		hosted: process.env.HOSTED === "true",
		apiUrl,
		airsideApiBaseUrl:
			process.env.AIRSIDE_API_BASE_URL ??
			"https://internal.llmgateway.io/v1/airside",
		playgroundUrl:
			process.env.PLAYGROUND_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3003"
				: "https://lounge.llmgateway.io"),
		devpassUrl:
			process.env.CODE_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3004"
				: "https://devpass.llmgateway.io"),
		apiBackendUrl: process.env.API_BACKEND_URL ?? apiUrl,
		uiUrl:
			process.env.UI_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3002"
				: "https://llmgateway.io"),
		docsUrl: process.env.DOCS_URL ?? "http://localhost:3005",
		githubUrl:
			process.env.GITHUB_URL ?? "https://github.com/theopenco/llmgateway",
		discordUrl: process.env.DISCORD_URL ?? "https://llmgateway.io/discord",
		githubAuth: !!process.env.GITHUB_CLIENT_ID,
		googleAuth: !!process.env.GOOGLE_CLIENT_ID,
		posthogKey: process.env.POSTHOG_KEY,
		posthogHost,
	};
}
