import { OpenAPIHono } from "@hono/zod-openapi";

import { apiAuth as auth } from "@/auth/config.js";
import { assertMayCallRoute } from "@/lib/unverified-account-gate.js";

import { db } from "@llmgateway/db";
import { accountBlockMessage } from "@llmgateway/shared/account-block";

import { activity } from "./activity.js";
import { adminAbuseReports } from "./admin-abuse-reports.js";
import { adminAirsideApi } from "./admin-airside-api.js";
import { adminAirsideCertification } from "./admin-airside-certification.js";
import { adminAirsidePayouts } from "./admin-airside-payouts.js";
import { adminAirside } from "./admin-airside.js";
import { adminBenchmarks } from "./admin-benchmarks.js";
import { adminBloodGateway } from "./admin-blood-gateway.js";
import { adminChildSafetyReview } from "./admin-child-safety-review.js";
import { adminChildSafetyStats } from "./admin-child-safety-stats.js";
import { adminContentFilterClassifiers } from "./admin-content-filter-classifiers.js";
import { adminContentFilterErrors } from "./admin-content-filter-errors.js";
import { adminContentFilterScores } from "./admin-content-filter-scores.js";
import { adminContentFilter } from "./admin-content-filter.js";
import { adminCreditAlerts } from "./admin-credit-alerts.js";
import { adminCrmCalls } from "./admin-crm-calls.js";
import { adminCrmIntegrations } from "./admin-crm-integrations.js";
import { adminCrm } from "./admin-crm.js";
import { adminFlaggedPayloads } from "./admin-flagged-payloads.js";
import { adminGrowth } from "./admin-growth.js";
import { adminInternalClassifierChecks } from "./admin-internal-classifier-checks.js";
import { adminLicense } from "./admin-license.js";
import { adminLimitHits } from "./admin-limit-hits.js";
import { adminLoad } from "./admin-load.js";
import { adminModelVerifications } from "./admin-model-verifications.js";
import { adminOrgBlocks } from "./admin-org-blocks.js";
import { adminOrgDetails } from "./admin-org-details.js";
import { adminProviderAccess } from "./admin-provider-access.js";
import adminProviderCredentials from "./admin-provider-credentials.js";
import { adminRoutingAnalytics } from "./admin-routing-analytics.js";
import { adminSdkAccess } from "./admin-sdk-access.js";
import { adminSdk } from "./admin-sdk.js";
import { adminUserLimits } from "./admin-user-limits.js";
import admin from "./admin.js";
import { airsideApiKeys } from "./airside-api-keys.js";
import { airsideRankings } from "./airside-rankings.js";
import { airside } from "./airside.js";
import { analytics } from "./analytics.js";
import { assistant } from "./assistant.js";
import { auditLogs } from "./audit-logs.js";
import { channelBots } from "./channel-bots.js";
import { chatPlans } from "./chat-plans.js";
import { chatProjects } from "./chat-projects.js";
import { chat } from "./chat.js";
import { chats } from "./chats.js";
import { complianceAlerts } from "./compliance-alerts.js";
import { connectors } from "./connectors.js";
import { creditAlerts } from "./credit-alerts.js";
import { customModels } from "./custom-models.js";
import { dataStreams } from "./data-streams.js";
import { devPlanCancellationFeedback } from "./dev-plan-cancellation-feedback.js";
import { devPlans } from "./dev-plans.js";
import { dynamicRoutes } from "./dynamic-routes.js";
import { escape } from "./escape.js";
import { guardrails } from "./guardrails.js";
import { installation } from "./installation.js";
import keysApi from "./keys-api.js";
import keysProvider from "./keys-provider.js";
import { logs } from "./logs.js";
import { loungeChat } from "./lounge-chat.js";
import { lounge } from "./lounge.js";
import masterKeys from "./master-keys.js";
import { modelRatings } from "./model-ratings.js";
import { modelSurvey } from "./model-survey.js";
import { notifications } from "./notifications.js";
import { organizationProjects } from "./organization-projects.js";
import { organizationSkills } from "./organization-skills.js";
import { organizationTeams } from "./organization-teams.js";
import { organizationWrapped } from "./organization-wrapped.js";
import organization from "./organization.js";
import { payments } from "./payments.js";
import playground from "./playground.js";
import projects from "./projects.js";
import { prompts } from "./prompts.js";
import { routingConfig } from "./routing-config.js";
import { sharedSessions } from "./shared-sessions.js";
import { skills } from "./skills.js";
import { sso } from "./sso.js";
import { subscriptions } from "./subscriptions.js";
import team from "./team.js";
import { user } from "./user.js";
import { video } from "./video.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const routes = new OpenAPIHono<ServerTypes>();

/** The caller's session, or the answer for somebody who may not act. */
async function signIn(c: Context<ServerTypes>, atBodyEnd = false) {
	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (!session?.user) {
		return { refusal: c.json({ message: "Unauthorized" }, 401) };
	}

	const user = await db.query.user.findFirst({
		where: { id: { eq: session.user.id } },
		columns: {
			id: true,
			status: true,
			blockReason: true,
			emailVerified: true,
			createdAt: true,
		},
	});
	if (user?.status === "deactivated") {
		return {
			refusal: c.json({ message: accountBlockMessage(user.blockReason) }, 403),
		};
	}
	if (user) {
		await assertMayCallRoute(c, user, { atBodyEnd });
	}
	return { session };
}

// Middleware to verify authentication
routes.use("/*", async (c, next) => {
	// Set first: signing in an unverified account may read the body.
	c.set("recheckSignIn", () => signIn(c, true));
	const { refusal, session } = await signIn(c);
	if (refusal) {
		return refusal;
	}

	c.set("user", session.user);
	c.set("session", session.session);

	return await next();
});

routes.route("/user", user);
routes.route("/installation", installation);
routes.route("/connectors", connectors);
routes.route("/bots", channelBots);
routes.route("/notifications", notifications);

routes.route("/logs", logs);

routes.route("/activity", activity);

routes.route("/admin", adminLicense);
routes.route("/admin", admin);
routes.route("/admin", adminProviderCredentials);
routes.route("/admin", adminOrgDetails);
routes.route("/admin", adminOrgBlocks);
routes.route("/admin", adminProviderAccess);
routes.route("/admin", adminRoutingAnalytics);
routes.route("/admin", adminContentFilter);
routes.route("/admin", adminContentFilterErrors);
routes.route("/admin", adminContentFilterClassifiers);
routes.route("/admin", adminContentFilterScores);
routes.route("/admin", adminFlaggedPayloads);
routes.route("/admin", adminChildSafetyReview);
routes.route("/admin", adminChildSafetyStats);
routes.route("/admin", adminAbuseReports);
routes.route("/admin", adminInternalClassifierChecks);
routes.route("/admin", adminLimitHits);
routes.route("/admin", adminLoad);
routes.route("/admin", adminBenchmarks);
routes.route("/admin", adminAirside);
routes.route("/admin", adminAirsideApi);
routes.route("/admin", adminAirsideCertification);
routes.route("/admin", adminAirsidePayouts);
routes.route("/admin", adminModelVerifications);
routes.route("/admin", adminSdk);
routes.route("/admin", adminCrm);
routes.route("/admin", adminCrmIntegrations);
routes.route("/admin", adminCrmCalls);
routes.route("/admin", adminGrowth);
routes.route("/admin", adminCreditAlerts);
routes.route("/admin", adminBloodGateway);
routes.route("/admin", adminUserLimits);

routes.route("/airside", airside);
routes.route("/airside", airsideApiKeys);
routes.route("/airside", airsideRankings);

routes.route("/analytics", analytics);

routes.route("/keys", keysApi);
routes.route("/keys", keysProvider);
routes.route("/master-keys", masterKeys);
routes.route("/projects", projects);
routes.route("/projects", sharedSessions);
routes.route("/playground", playground);

routes.route("/orgs", organization);
routes.route("/orgs", organizationProjects);
routes.route("/orgs", organizationWrapped);
routes.route("/orgs", organizationSkills);
routes.route("/orgs", complianceAlerts);
routes.route("/orgs", creditAlerts);
routes.route("/team", team);
routes.route("/team", organizationTeams);
routes.route("/payments", payments);
routes.route("/chat", chat);
routes.route("/chats", chats);
routes.route("/chat-projects", chatProjects);
routes.route("/skills", skills);
routes.route("/subscriptions", subscriptions);
routes.route("/dev-plans", devPlans);
routes.route("/dev-plan-cancellation-feedback", devPlanCancellationFeedback);
routes.route("/chat-plans", chatPlans);
routes.route("/lounge", lounge);
routes.route("/lounge", loungeChat);
routes.route("/escape", escape);
routes.route("/assistant", assistant);
routes.route("/audit-logs", auditLogs);
routes.route("/data-streams", dataStreams);
routes.route("/model-ratings", modelRatings);
routes.route("/model-survey", modelSurvey);
routes.route("/guardrails", guardrails);
routes.route("/routing-config", routingConfig);
routes.route("/dynamic-routes", dynamicRoutes);
routes.route("/custom-models", customModels);
routes.route("/prompts", prompts);
routes.route("/video", video);
routes.route("/sso", sso);
routes.route("/admin", adminSdkAccess);
