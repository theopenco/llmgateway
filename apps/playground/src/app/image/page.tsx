import { cookies } from "next/headers";
import { notFound } from "next/navigation";

import { LastUsedProjectTracker } from "@/components/last-used-project-tracker";
import ImagePageClient from "@/components/playground/image-page-client";
import { PlaygroundSeoSection } from "@/components/seo/playground-seo-section";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import {
	decodeModelPreference,
	IMAGE_MODEL_COOKIE,
	IMAGE_SERVICE_TIER_COOKIE,
} from "@/lib/model-preferences";
import { fetchServerData } from "@/lib/server-api";

import type { Project, Organization } from "@/lib/types";
import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "AI Image Generator — Compare Models",
	description:
		"Generate images from text prompts, compare supported image models, and save results in Lounge. One account for image generation and AI chat.",
	alternates: { canonical: "/image" },
	openGraph: {
		title: "AI Image Generator — Compare Models | Lounge",
		description:
			"Generate images from text prompts, compare supported image models, and save results in Lounge. One account for image generation and AI chat.",
		type: "website",
		url: "https://lounge.llmgateway.io/image",
	},
};

export default async function ImagePage({
	searchParams,
}: {
	searchParams: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await searchParams;
	const cookieStore = await cookies();
	const initialModelPreference = decodeModelPreference(
		cookieStore.get(IMAGE_MODEL_COOKIE)?.value,
	);
	const initialServiceTierPreference = decodeModelPreference(
		cookieStore.get(IMAGE_SERVICE_TIER_COOKIE)?.value,
	);

	// Ensure the dedicated Chat org exists, then list it so it can back the
	// default billing context for the playground. Its response already names
	// the Chat org, so the default selection's projects fetch can start as
	// soon as it resolves instead of after the org list.
	const chatOrgPromise = fetchServerData<{
		organizationId: string;
		projectId: string;
	}>("GET", "/playground/chat-org");

	const [
		models,
		providers,
		initialOrganizationsData,
		orgIdProjectsData,
		chatOrgData,
		chatOrgProjectsData,
	] = await Promise.all([
		fetchModels(),
		fetchProviders(),
		chatOrgPromise.then(() =>
			fetchServerData("GET", "/orgs", {
				params: { query: { includeChat: "true" } },
			}),
		),
		orgId
			? fetchServerData("GET", "/orgs/{id}/projects", {
					params: {
						path: {
							id: orgId,
						},
					},
				})
			: null,
		chatOrgPromise,
		orgId
			? null
			: chatOrgPromise.then((chatOrg) =>
					chatOrg
						? fetchServerData("GET", "/orgs/{id}/projects", {
								params: { path: { id: chatOrg.organizationId } },
							})
						: null,
				),
	]);

	let initialProjectsData = (orgIdProjectsData ?? null) as {
		projects: Project[];
	} | null;

	if (
		projectId &&
		initialProjectsData &&
		typeof initialProjectsData === "object" &&
		"projects" in initialProjectsData
	) {
		const projects = (initialProjectsData as { projects: Project[] }).projects;
		const currentProject = projects.find((p: Project) => p.id === projectId);

		if (!currentProject) {
			notFound();
		}
	}

	const allOrganizations = (
		initialOrganizationsData &&
		typeof initialOrganizationsData === "object" &&
		"organizations" in initialOrganizationsData
			? (initialOrganizationsData as { organizations: Organization[] })
					.organizations
			: []
	) as Organization[];
	// The Chat org backs the default billing context and must not appear in the
	// dashboard org switcher.
	const chatOrg = allOrganizations.find((o) => o.kind === "chat") ?? null;
	const organizations = allOrganizations.filter((o) => o.kind === "default");
	const selectedOrganization =
		(orgId ? organizations.find((o) => o.id === orgId) : null) ??
		chatOrg ??
		organizations[0] ??
		null;

	if (!selectedOrganization) {
		return <PlaygroundSeoSection variant="image" />;
	}

	if (
		!initialProjectsData &&
		selectedOrganization &&
		selectedOrganization.id === chatOrgData?.organizationId
	) {
		initialProjectsData = chatOrgProjectsData as { projects: Project[] } | null;
	}

	if (!initialProjectsData && selectedOrganization?.id) {
		try {
			initialProjectsData = (await fetchServerData(
				"GET",
				"/orgs/{id}/projects",
				{
					params: {
						path: {
							id: selectedOrganization.id,
						},
					},
				},
			)) as { projects: Project[] };
		} catch (error) {
			console.warn(
				"Failed to fetch projects for organization:",
				selectedOrganization?.id,
				error,
			);
		}
	}

	const projects = (initialProjectsData?.projects ?? []) as Project[];

	let selectedProject: Project | null = null;
	if (projectId) {
		selectedProject = projects.find((p) => p.id === projectId) ?? null;
		if (projectId && !selectedProject && projectId.length > 0) {
			notFound();
		}
	} else if (selectedOrganization?.id) {
		const cookieName = `llmgateway-last-used-project-${selectedOrganization.id}`;
		const lastUsed = cookieStore.get(cookieName)?.value;
		if (lastUsed) {
			selectedProject = projects.find((p) => p.id === lastUsed) ?? null;
		}
	}
	selectedProject ??= projects[0] ?? null;

	return (
		<>
			{selectedOrganization?.id && selectedProject?.id ? (
				<LastUsedProjectTracker
					orgId={selectedOrganization.id}
					projectId={selectedProject.id}
					rememberOrg={selectedOrganization.kind === "default"}
				/>
			) : null}
			<ImagePageClient
				// Pre-filtered server-side (same predicate as the client) so the
				// multi-MB full catalogue never crosses the RSC boundary.
				models={models.filter((m) => m.output?.includes("image"))}
				providers={providers}
				organizations={organizations}
				selectedOrganization={selectedOrganization}
				projects={projects}
				selectedProject={selectedProject}
				initialModelPreference={initialModelPreference}
				initialServiceTierPreference={initialServiceTierPreference}
			/>
		</>
	);
}
