import { cookies } from "next/headers";

import { EscapeClient } from "@/components/escape/escape-client";
import { LastUsedProjectTracker } from "@/components/last-used-project-tracker";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import {
	decodeModelPreference,
	ESCAPE_MODEL_COOKIE,
	isRetiredModelPreference,
} from "@/lib/model-preferences";
import { isGroupChatModel } from "@/lib/model-studio";
import { fetchServerData } from "@/lib/server-api";

import {
	ESCAPE_FIRST_LEVEL_ID,
	isValidLevelId,
} from "@llmgateway/shared/sandbox-escape";

import type { Organization, Project } from "@/lib/types";
import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "Sandbox Escape — Can Your LLM Break Out?",
	description:
		"Pick a model and watch it try to escape a sandboxed container, one billed API call per move. Five levels, a public leaderboard, and a shareable result.",
	alternates: { canonical: "/escape" },
	openGraph: {
		title: "Sandbox Escape — Can Your LLM Break Out?",
		description:
			"Every model gets the same five maps. One API call per step. See which one actually escapes.",
		url: "/escape",
	},
};

export default async function EscapePage({
	searchParams,
}: {
	searchParams: Promise<{ orgId?: string; projectId?: string; level?: string }>;
}) {
	const { orgId, projectId, level } = await searchParams;
	const cookieStore = await cookies();
	const storedModelPreference = decodeModelPreference(
		cookieStore.get(ESCAPE_MODEL_COOKIE)?.value,
	);

	const requestedLevel = Number(level);
	const initialLevelId = isValidLevelId(requestedLevel)
		? requestedLevel
		: ESCAPE_FIRST_LEVEL_ID;

	// The chat-org call must precede the org list read: it creates the Chat
	// organization as a side effect. Its response also names the Chat org, so
	// the default selection's projects fetch can start as soon as it resolves
	// instead of after the org list.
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
					params: { path: { id: orgId } },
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

	const escapeModels = models.filter(isGroupChatModel);
	// Validate the saved pick before the catalogue is narrowed: a retired or
	// unplayable model would pass the client's checks against the narrowed
	// list and leave the game pinned to a model every move rejects. Drop the
	// pick only when the full catalogue positively shows it cannot play a
	// text game: present, excluded by the picker filter, and without text
	// output. A pick missing from the catalogue may be newer than a stale or
	// empty fallback copy, and one the picker merely hides (e.g. text+image)
	// still plays; dropping either would make the client overwrite the
	// preference cookie with the default.
	const [preferenceTarget = ""] = (storedModelPreference ?? "").split(":");
	const preferenceModelId = preferenceTarget.includes("/")
		? preferenceTarget.split("/", 2)[1]
		: preferenceTarget;
	const preferenceModel = models.find(
		(model) => model.id === preferenceModelId,
	);
	// Mirrors the gateway's /v1/chat/completions gate: an all-realtime model
	// is rejected there, so every move would fail.
	const realtimeOnly =
		preferenceModel !== undefined &&
		preferenceModel.mappings.length > 0 &&
		preferenceModel.mappings.every(
			(mapping) =>
				mapping.realtime === true || mapping.realtimeTranscription === true,
		);
	const unplayable =
		preferenceModel !== undefined &&
		!isGroupChatModel(preferenceModel) &&
		(!(preferenceModel.output?.includes("text") ?? true) || realtimeOnly);
	const initialModelPreference =
		storedModelPreference &&
		!isRetiredModelPreference(storedModelPreference, models) &&
		!unplayable
			? storedModelPreference
			: null;
	// A preserved pick the picker filter merely hides (e.g. text+image) must
	// still resolve to a label and stay selectable, so it rides along.
	const pickerModels =
		preferenceModel &&
		initialModelPreference &&
		!escapeModels.some((model) => model.id === preferenceModel.id)
			? [...escapeModels, preferenceModel]
			: escapeModels;

	let initialProjectsData = (orgIdProjectsData ?? null) as {
		projects: Project[];
	} | null;

	const allOrganizations = (
		initialOrganizationsData &&
		typeof initialOrganizationsData === "object" &&
		"organizations" in initialOrganizationsData
			? (initialOrganizationsData as { organizations: Organization[] })
					.organizations
			: []
	) as Organization[];
	const chatOrg = allOrganizations.find((o) => o.kind === "chat") ?? null;
	const organizations = allOrganizations.filter((o) => o.kind === "default");
	const selectedOrganization =
		(orgId ? organizations.find((o) => o.id === orgId) : null) ??
		chatOrg ??
		organizations[0] ??
		null;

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
				{ params: { path: { id: selectedOrganization.id } } },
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
	} else if (selectedOrganization?.id) {
		const lastUsed = cookieStore.get(
			`llmgateway-last-used-project-${selectedOrganization.id}`,
		)?.value;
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
			<EscapeClient
				// Pre-filtered server-side to text chat models, which is all the
				// game can play, so the multi-MB catalogue never crosses the RSC
				// boundary (same as the group chat page).
				models={pickerModels}
				providers={providers}
				selectedOrganization={selectedOrganization}
				selectedProject={selectedProject}
				initialModelPreference={initialModelPreference}
				initialLevelId={initialLevelId}
			/>
		</>
	);
}
