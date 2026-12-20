export interface AppConfig {
	hosted: boolean;
	apiUrl: string;
	uiUrl: string;
	airsideUrl: string;
	devpassUrl: string;
	apiBackendUrl: string;
	githubUrl: string;
	discordUrl: string;
	twitterUrl: string;
	docsUrl: string;
	adminUrl: string;
	posthogKey?: string;
	posthogHost?: string;
	githubAuth: boolean;
	googleAuth: boolean;
}

export function getConfig(): AppConfig {
	const apiUrl = process.env.API_URL ?? "http://localhost:4002";
	return {
		hosted: process.env.HOSTED === "true",
		apiUrl,
		airsideUrl:
			process.env.AIRSIDE_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3007"
				: "https://airside.llmgateway.io"),
		devpassUrl:
			process.env.CODE_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3004"
				: "https://devpass.llmgateway.io"),
		uiUrl:
			process.env.UI_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3002"
				: "https://llmgateway.io"),
		apiBackendUrl: process.env.API_BACKEND_URL ?? apiUrl,
		githubUrl:
			process.env.GITHUB_URL ?? "https://github.com/theopenco/llmgateway",
		discordUrl: process.env.DISCORD_URL ?? "https://llmgateway.io/discord",
		twitterUrl: process.env.TWITTER_URL ?? "https://x.com/llmgateway",
		docsUrl:
			process.env.DOCS_URL ??
			(process.env.NODE_ENV === "development"
				? "http://localhost:3005"
				: "https://docs.llmgateway.io"),
		adminUrl: process.env.ADMIN_URL ?? "http://localhost:3006",
		posthogKey: process.env.POSTHOG_KEY,
		posthogHost: process.env.POSTHOG_HOST,
		githubAuth: !!process.env.GITHUB_CLIENT_ID,
		googleAuth: !!process.env.GOOGLE_CLIENT_ID,
	};
}
