import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { LastUsedProjectTracker } from "@/components/last-used-project-tracker";
import ChatPageClient from "@/components/playground/chat-page-client";
import OrgPageClient from "@/components/playground/org-page-client";
import { LoungeLandingSections } from "@/components/seo/lounge-landing-sections";
import { PlaygroundSeoSection } from "@/components/seo/playground-seo-section";
import { CHAT_CONTEXT_COOKIE } from "@/lib/constants";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import { getRandomHeroSuggestionGroups } from "@/lib/hero-suggestions";
import { isChatPickerModel } from "@/lib/model-studio";
import { fetchServerData } from "@/lib/server-api";

import { findFallbackOrganization } from "@llmgateway/shared/organization-fallback";
import { carrySignupMethod } from "@llmgateway/shared/signup-method";

import type { Organization, Project } from "@/lib/types";

export interface GatewayModel {
	id: string;
	name?: string;
	architecture?: { input_modalities?: string[] };
}

export interface PlaygroundSearchParams {
	orgId?: string;
	projectId?: string;
	q?: string;
	hints?: string;
	signup_method?: string | string[];
	model?: string | string[];
	compare?: string | string[];
}

export interface OrgShareView {
	organizationId: string;
	shareId?: string;
}

interface RenderPlaygroundShellOptions {
	searchParams: PlaygroundSearchParams;
	orgShareView?: OrgShareView;
}

export async function renderPlaygroundShell({
	searchParams,
	orgShareView,
}: RenderPlaygroundShellOptions) {
	const { q, hints } = searchParams;
	const orgId = orgShareView?.organizationId ?? searchParams.orgId;
	const { projectId } = searchParams;
	let { model } = searchParams;
	const cookieStore = await cookies();

	if (hints === "search" && !model) {
		model = "google-ai-studio/gemini-3-flash-preview";
		const newParams = new URLSearchParams();
		if (orgId) {
			newParams.set("orgId", orgId);
		}
		if (projectId) {
			newParams.set("projectId", projectId);
		}
		if (q) {
			newParams.set("q", q);
		}
		if (hints) {
			newParams.set("hints", hints);
		}
		newParams.set("model", model);
		redirect(
			carrySignupMethod(
				`/?${newParams.toString()}`,
				searchParams.signup_method,
			),
		);
	}

	// Start the model catalogue fetches immediately — they don't depend on any
	// of the org/billing lookups below, so they resolve while those run.
	const modelsPromise = fetchModels();
	const providersPromise = fetchProviders();

	// The chat-org lookup is independent of the org/plan lookups below, and the
	// plan-redirect path re-runs this same request with an orgId anyway, so
	// sequencing it after the redirect check saved nothing. fetchServerData
	// never rejects, so an abandoned promise on the redirect path is harmless.
	const chatOrgPromise = fetchServerData("GET", "/playground/chat-org");

	// Personal context (no orgId): the projects list hangs off the chat org, so
	// chain it to start the moment the chat org resolves instead of after every
	// other await in this component.
	const chatProjectsPromise = orgId
		? null
		: chatOrgPromise.then((data) =>
				data && typeof data === "object" && "organizationId" in data
					? fetchServerData("GET", "/orgs/{id}/projects", {
							params: {
								path: {
									id: (data as { organizationId: string }).organizationId,
								},
							},
						})
					: null,
			);

	const shouldCheckChatPlan =
		!orgId && !orgShareView && !cookieStore.get(CHAT_CONTEXT_COOKIE);

	// /orgs, the chat-plan status, and the orgId-scoped projects list are
	// mutually independent (the projects fetch only happens with an orgId, the
	// plan check only without one), so resolve them in one round trip, next to
	// the chat-org fetch already in flight.
	const [initialOrganizationsData, chatPlanStatusData, eagerProjectsData] =
		await Promise.all([
			fetchServerData("GET", "/orgs"),
			shouldCheckChatPlan ? fetchServerData("GET", "/chat-plans/status") : null,
			orgId
				? fetchServerData("GET", "/orgs/{id}/projects", {
						params: {
							path: {
								id: orgId,
							},
						},
					}).catch((error) => {
						console.warn(
							"Failed to fetch projects for organization:",
							orgId,
							error,
						);
						return null;
					})
				: null,
		]);
	const allOrganizations = (
		initialOrganizationsData &&
		typeof initialOrganizationsData === "object" &&
		"organizations" in initialOrganizationsData
			? (initialOrganizationsData as { organizations: Organization[] })
					.organizations
			: []
	) as Organization[];

	const organizations = allOrganizations.filter((o) => o.kind === "default");

	// Prefer a funded admin org when the user has no Chat plan, then fall back
	// to memberships with private balances and let the gateway check spending.
	// An explicitly selected Chat plan context skips this fallback.
	if (shouldCheckChatPlan) {
		const chatPlanStatus =
			chatPlanStatusData &&
			typeof chatPlanStatusData === "object" &&
			"chatPlan" in chatPlanStatusData
				? (chatPlanStatusData as { chatPlan: string; regularCredits: string })
				: null;
		const hasChatPlanAccess =
			!chatPlanStatus ||
			chatPlanStatus.chatPlan !== "none" ||
			Number(chatPlanStatus.regularCredits) > 0;
		if (!hasChatPlanAccess) {
			const availableOrganization = findFallbackOrganization(organizations);
			if (availableOrganization) {
				const nextParams = new URLSearchParams();
				for (const [key, value] of Object.entries(searchParams)) {
					if (typeof value === "string") {
						nextParams.set(key, value);
					}
				}
				nextParams.set("orgId", availableOrganization.id);
				redirect(`/?${nextParams.toString()}`);
			}
		}
	}

	// The dedicated Chat org backs the "Personal" context
	// (selectedOrganization === null): generation, billing, and top-ups all run
	// under it. It is created on demand and never appears in the org switcher,
	// which lists real dashboard orgs for shared-chat views only.
	const chatOrgData = await chatOrgPromise;
	const chatOrg =
		chatOrgData &&
		typeof chatOrgData === "object" &&
		"organizationId" in chatOrgData
			? (chatOrgData as { organizationId: string; projectId: string })
			: null;

	if (
		orgShareView &&
		!organizations.some((org) => org.id === orgShareView.organizationId)
	) {
		notFound();
	}

	let initialProjectsData = eagerProjectsData as {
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

	const selectedOrganization =
		(orgId ? organizations.find((o) => o.id === orgId) : null) ?? null;

	// Personal context (no org selected): generation + billing run under the
	// dedicated Chat org, so resolve its project instead of falling back to the
	// first dashboard org — that fallback silently billed the wrong organization.
	const projectOrgId =
		selectedOrganization?.id ?? chatOrg?.organizationId ?? null;

	if (!initialProjectsData && projectOrgId) {
		// The chained personal-context fetch covers the common path; the direct
		// fetch remains for the rare retry (an orgId-scoped fetch that failed).
		initialProjectsData = (await (chatProjectsPromise ??
			fetchServerData("GET", "/orgs/{id}/projects", {
				params: {
					path: {
						id: projectOrgId,
					},
				},
			}))) as { projects: Project[] } | null;
	}

	const projects = (initialProjectsData?.projects ?? []) as Project[];
	const [models, providers] = await Promise.all([
		modelsPromise,
		providersPromise,
	]);

	let selectedProject: Project | null = null;
	if (projectId) {
		selectedProject = projects.find((p) => p.id === projectId) ?? null;
		if (projectId && !selectedProject && projectId.length > 0) {
			notFound();
		}
	} else if (projectOrgId) {
		const cookieName = `llmgateway-last-used-project-${projectOrgId}`;
		const lastUsed = cookieStore.get(cookieName)?.value;
		if (lastUsed) {
			selectedProject = projects.find((p) => p.id === lastUsed) ?? null;
		}
	}
	// In the personal (chat) context, prefer the chat org's resolved project.
	if (!selectedProject && !selectedOrganization && chatOrg) {
		selectedProject = projects.find((p) => p.id === chatOrg.projectId) ?? null;
	}
	selectedProject ??= projects[0] ?? null;

	if (orgShareView) {
		return (
			<OrgPageClient
				organizationId={orgShareView.organizationId}
				shareId={orgShareView.shareId ?? null}
				organizations={organizations}
				selectedOrganization={selectedOrganization}
			/>
		);
	}

	// The chat org is provisioned on demand for every signed-in user, so its
	// absence is a cheap signed-out signal (no extra request). Signed-out
	// visitors — which includes crawlers — get the visible landing sections
	// below the app; members keep the clean full-viewport chat.
	const isMember = chatOrg !== null;
	const modelParam = Array.isArray(model) ? model[0] : model;
	const { compare } = searchParams;
	const compareParam = Array.isArray(compare) ? compare[0] : compare;
	const initialComparisonPanels =
		compareParam === "1" && modelParam
			? modelParam
					.split(",")
					.slice(1)
					.filter(Boolean)
					.slice(0, 2)
					.map((id) => ({
						model: id,
						heroSuggestions: getRandomHeroSuggestionGroups(),
					}))
			: [];

	return (
		<>
			{projectOrgId && selectedProject?.id ? (
				<LastUsedProjectTracker
					orgId={projectOrgId}
					projectId={selectedProject.id}
					rememberOrg={selectedOrganization !== null}
				/>
			) : null}
			<ChatPageClient
				initiallySignedOut={
					!cookieStore.has("better-auth.session_token") &&
					!cookieStore.has("__Secure-better-auth.session_token")
				}
				models={models.filter(isChatPickerModel)}
				providers={providers}
				organizations={organizations}
				selectedOrganization={selectedOrganization}
				projects={projects}
				selectedProject={selectedProject}
				initialPrompt={q}
				enableWebSearch={hints === "search"}
				heroSuggestions={getRandomHeroSuggestionGroups()}
				initialComparisonPanels={initialComparisonPanels}
			/>
			{/* After the app, so its links do not come first in the tab order. */}
			{isMember ? <PlaygroundSeoSection variant="chat" /> : null}
			{isMember ? null : <LoungeLandingSections />}
		</>
	);
}
