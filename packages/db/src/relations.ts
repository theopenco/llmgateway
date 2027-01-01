import { defineRelations } from "drizzle-orm";

import * as schema from "./schema.js";

export const relations = defineRelations(schema, (r) => ({
	user: {
		userOrganizations: r.many.userOrganization(),
		passkeys: r.many.passkey({
			from: r.user.id,
			to: r.passkey.userId,
		}),
		chats: r.many.chat({
			from: r.user.id,
			to: r.chat.userId,
		}),
		chatShares: r.many.chatShare({
			from: r.user.id,
			to: r.chatShare.userId,
		}),
		createdApiKeys: r.many.apiKey({
			from: r.user.id,
			to: r.apiKey.createdBy,
		}),
		createdMasterKeys: r.many.masterKey({
			from: r.user.id,
			to: r.masterKey.createdBy,
		}),
		auditLogs: r.many.auditLog({
			from: r.user.id,
			to: r.auditLog.userId,
		}),
		favoriteModels: r.many.userFavoriteModel({
			from: r.user.id,
			to: r.userFavoriteModel.userId,
		}),
		modelRatings: r.many.modelRating({
			from: r.user.id,
			to: r.modelRating.userId,
		}),
		modelSurveyResponses: r.many.modelSurveyResponse({
			from: r.user.id,
			to: r.modelSurveyResponse.userId,
		}),
		skills: r.many.skill({
			from: r.user.id,
			to: r.skill.userId,
		}),
		imageHistory: r.many.playgroundImageHistory({
			from: r.user.id,
			to: r.playgroundImageHistory.userId,
		}),
		videoHistory: r.many.playgroundVideoHistory({
			from: r.user.id,
			to: r.playgroundVideoHistory.userId,
		}),
		loungePointEvents: r.many.loungePointEvent({
			from: r.user.id,
			to: r.loungePointEvent.userId,
		}),
	},
	organization: {
		skills: r.many.organizationSkill(),
		userOrganizations: r.many.userOrganization(),
		creditBalanceAlerts: r.many.creditBalanceAlert(),
		devPlanCardFingerprintHistory: r.many.devPlanCardFingerprintHistory(),
		teams: r.many.organizationTeam(),
		ssoTeamMappings: r.many.ssoTeamMapping(),
		projects: r.many.project(),
		providerKeys: r.many.providerKey(),
		masterKeys: r.many.masterKey({
			from: r.organization.id,
			to: r.masterKey.organizationId,
		}),
		videoJobs: r.many.videoJob({
			from: r.organization.id,
			to: r.videoJob.organizationId,
		}),
		referralsGiven: r.many.referral({
			from: r.organization.id,
			to: r.referral.referrerOrganizationId,
		}),
		auditLogs: r.many.auditLog({
			from: r.organization.id,
			to: r.auditLog.organizationId,
		}),
		// Org-level rows only; project overrides live on the project relations.
		guardrailConfig: r.one.guardrailConfig({
			from: r.organization.id,
			to: r.guardrailConfig.organizationId,
			where: { projectId: { isNull: true } },
		}),
		guardrailRules: r.many.guardrailRule({
			from: r.organization.id,
			to: r.guardrailRule.organizationId,
			where: { projectId: { isNull: true } },
		}),
		guardrailViolations: r.many.guardrailViolation({
			from: r.organization.id,
			to: r.guardrailViolation.organizationId,
		}),
		discounts: r.many.discount({
			from: r.organization.id,
			to: r.discount.organizationId,
		}),
		rateLimits: r.many.rateLimit({
			from: r.organization.id,
			to: r.rateLimit.organizationId,
		}),
		followUpEmails: r.many.followUpEmail({
			from: r.organization.id,
			to: r.followUpEmail.organizationId,
		}),
		paymentFailures: r.many.paymentFailure({
			from: r.organization.id,
			to: r.paymentFailure.organizationId,
		}),
		endCustomers: r.many.endCustomer({
			from: r.organization.id,
			to: r.endCustomer.organizationId,
		}),
		wallets: r.many.wallet({
			from: r.organization.id,
			to: r.wallet.organizationId,
		}),
		endUserSessions: r.many.endUserSession({
			from: r.organization.id,
			to: r.endUserSession.organizationId,
		}),
		modelSurveyResponses: r.many.modelSurveyResponse({
			from: r.organization.id,
			to: r.modelSurveyResponse.organizationId,
		}),
	},
	devPlanCardFingerprintHistory: {
		organization: r.one.organization({
			from: r.devPlanCardFingerprintHistory.organizationId,
			to: r.organization.id,
		}),
	},
	referral: {
		referrerOrganization: r.one.organization({
			from: r.referral.referrerOrganizationId,
			to: r.organization.id,
		}),
		referredOrganization: r.one.organization({
			from: r.referral.referredOrganizationId,
			to: r.organization.id,
		}),
	},
	userOrganization: {
		user: r.one.user({
			from: r.userOrganization.userId,
			to: r.user.id,
		}),
		organization: r.one.organization({
			from: r.userOrganization.organizationId,
			to: r.organization.id,
		}),
		team: r.one.organizationTeam({
			from: r.userOrganization.teamId,
			to: r.organizationTeam.id,
		}),
		userProjects: r.many.userProject({
			from: r.userOrganization.id,
			to: r.userProject.userOrganizationId,
		}),
		iamRules: r.many.userIamRule({
			from: r.userOrganization.id,
			to: r.userIamRule.userOrganizationId,
		}),
	},
	organizationTeam: {
		organization: r.one.organization({
			from: r.organizationTeam.organizationId,
			to: r.organization.id,
		}),
		members: r.many.userOrganization({
			from: r.organizationTeam.id,
			to: r.userOrganization.teamId,
		}),
		projects: r.many.organizationTeamProject({
			from: r.organizationTeam.id,
			to: r.organizationTeamProject.teamId,
		}),
		iamRules: r.many.organizationTeamIamRule({
			from: r.organizationTeam.id,
			to: r.organizationTeamIamRule.teamId,
		}),
		ssoMappings: r.many.ssoTeamMapping({
			from: r.organizationTeam.id,
			to: r.ssoTeamMapping.teamId,
		}),
	},
	ssoTeamMapping: {
		organization: r.one.organization({
			from: r.ssoTeamMapping.organizationId,
			to: r.organization.id,
		}),
		team: r.one.organizationTeam({
			from: r.ssoTeamMapping.teamId,
			to: r.organizationTeam.id,
		}),
	},
	organizationTeamIamRule: {
		team: r.one.organizationTeam({
			from: r.organizationTeamIamRule.teamId,
			to: r.organizationTeam.id,
		}),
	},
	organizationTeamProject: {
		team: r.one.organizationTeam({
			from: r.organizationTeamProject.teamId,
			to: r.organizationTeam.id,
		}),
		project: r.one.project({
			from: r.organizationTeamProject.projectId,
			to: r.project.id,
		}),
	},
	userIamRule: {
		userOrganization: r.one.userOrganization({
			from: r.userIamRule.userOrganizationId,
			to: r.userOrganization.id,
		}),
	},
	userProject: {
		userOrganization: r.one.userOrganization({
			from: r.userProject.userOrganizationId,
			to: r.userOrganization.id,
		}),
		project: r.one.project({
			from: r.userProject.projectId,
			to: r.project.id,
		}),
	},
	organizationInvite: {
		organization: r.one.organization({
			from: r.organizationInvite.organizationId,
			to: r.organization.id,
		}),
		inviter: r.one.user({
			from: r.organizationInvite.invitedBy,
			to: r.user.id,
		}),
	},
	ssoDefaultProject: {
		organization: r.one.organization({
			from: r.ssoDefaultProject.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.ssoDefaultProject.projectId,
			to: r.project.id,
		}),
	},
	project: {
		organization: r.one.organization({
			from: r.project.organizationId,
			to: r.organization.id,
		}),
		userProjects: r.many.userProject({
			from: r.project.id,
			to: r.userProject.projectId,
		}),
		organizationTeams: r.many.organizationTeamProject({
			from: r.project.id,
			to: r.organizationTeamProject.projectId,
		}),
		apiKeys: r.many.apiKey(),
		logs: r.many.log(),
		videoJobs: r.many.videoJob({
			from: r.project.id,
			to: r.videoJob.projectId,
		}),
		routingConfig: r.one.routingConfig({
			from: r.project.id,
			to: r.routingConfig.projectId,
		}),
		dynamicRoutes: r.many.dynamicRoute({
			from: r.project.id,
			to: r.dynamicRoute.projectId,
		}),
		endCustomers: r.many.endCustomer({
			from: r.project.id,
			to: r.endCustomer.projectId,
		}),
		wallets: r.many.wallet({
			from: r.project.id,
			to: r.wallet.projectId,
		}),
		endUserSessions: r.many.endUserSession({
			from: r.project.id,
			to: r.endUserSession.projectId,
		}),
		webhookEndpoints: r.many.webhookEndpoint({
			from: r.project.id,
			to: r.webhookEndpoint.projectId,
		}),
		guardrailConfig: r.one.guardrailConfig({
			from: r.project.id,
			to: r.guardrailConfig.projectId,
		}),
		guardrailRules: r.many.guardrailRule({
			from: r.project.id,
			to: r.guardrailRule.projectId,
		}),
	},
	webhookEndpoint: {
		organization: r.one.organization({
			from: r.webhookEndpoint.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.webhookEndpoint.projectId,
			to: r.project.id,
		}),
		deliveries: r.many.platformWebhookDelivery({
			from: r.webhookEndpoint.id,
			to: r.platformWebhookDelivery.webhookEndpointId,
		}),
	},
	platformWebhookDelivery: {
		endpoint: r.one.webhookEndpoint({
			from: r.platformWebhookDelivery.webhookEndpointId,
			to: r.webhookEndpoint.id,
		}),
	},
	endCustomer: {
		organization: r.one.organization({
			from: r.endCustomer.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.endCustomer.projectId,
			to: r.project.id,
		}),
		wallet: r.one.wallet({
			from: r.endCustomer.id,
			to: r.wallet.endCustomerId,
		}),
		ledger: r.many.walletLedger({
			from: r.endCustomer.id,
			to: r.walletLedger.endCustomerId,
		}),
		sessions: r.many.endUserSession({
			from: r.endCustomer.id,
			to: r.endUserSession.endCustomerId,
		}),
	},
	wallet: {
		endCustomer: r.one.endCustomer({
			from: r.wallet.endCustomerId,
			to: r.endCustomer.id,
		}),
		project: r.one.project({
			from: r.wallet.projectId,
			to: r.project.id,
		}),
		organization: r.one.organization({
			from: r.wallet.organizationId,
			to: r.organization.id,
		}),
		ledger: r.many.walletLedger({
			from: r.wallet.id,
			to: r.walletLedger.walletId,
		}),
		sessions: r.many.endUserSession({
			from: r.wallet.id,
			to: r.endUserSession.walletId,
		}),
	},
	endUserSession: {
		organization: r.one.organization({
			from: r.endUserSession.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.endUserSession.projectId,
			to: r.project.id,
		}),
		endCustomer: r.one.endCustomer({
			from: r.endUserSession.endCustomerId,
			to: r.endCustomer.id,
		}),
		wallet: r.one.wallet({
			from: r.endUserSession.walletId,
			to: r.wallet.id,
		}),
		creator: r.one.user({
			from: r.endUserSession.createdBy,
			to: r.user.id,
		}),
		logs: r.many.log({
			from: r.endUserSession.id,
			to: r.log.endUserSessionId,
		}),
	},
	walletLedger: {
		wallet: r.one.wallet({
			from: r.walletLedger.walletId,
			to: r.wallet.id,
		}),
		endCustomer: r.one.endCustomer({
			from: r.walletLedger.endCustomerId,
			to: r.endCustomer.id,
		}),
		organization: r.one.organization({
			from: r.walletLedger.organizationId,
			to: r.organization.id,
		}),
	},
	routingConfig: {
		project: r.one.project({
			from: r.routingConfig.projectId,
			to: r.project.id,
		}),
	},
	dynamicRoute: {
		project: r.one.project({
			from: r.dynamicRoute.projectId,
			to: r.project.id,
		}),
		versions: r.many.dynamicRouteVersion({
			from: r.dynamicRoute.id,
			to: r.dynamicRouteVersion.routeId,
		}),
		publishedVersion: r.one.dynamicRouteVersion({
			from: r.dynamicRoute.publishedVersionId,
			to: r.dynamicRouteVersion.id,
		}),
	},
	dynamicRouteVersion: {
		route: r.one.dynamicRoute({
			from: r.dynamicRouteVersion.routeId,
			to: r.dynamicRoute.id,
		}),
	},
	apiKey: {
		project: r.one.project({
			from: r.apiKey.projectId,
			to: r.project.id,
		}),
		logs: r.many.log(),
		videoJobs: r.many.videoJob({
			from: r.apiKey.id,
			to: r.videoJob.apiKeyId,
		}),
		iamRules: r.many.apiKeyIamRule(),
		creator: r.one.user({
			from: r.apiKey.createdBy,
			to: r.user.id,
		}),
		// Browser-session wallet binding now lives on end_user_session.
		wallet: r.one.wallet({
			from: r.apiKey.endCustomerWalletId,
			to: r.wallet.id,
		}),
	},
	apiKeyIamRule: {
		apiKey: r.one.apiKey({
			from: r.apiKeyIamRule.apiKeyId,
			to: r.apiKey.id,
		}),
	},
	masterKey: {
		organization: r.one.organization({
			from: r.masterKey.organizationId,
			to: r.organization.id,
		}),
		creator: r.one.user({
			from: r.masterKey.createdBy,
			to: r.user.id,
		}),
	},
	providerKey: {
		organization: r.one.organization({
			from: r.providerKey.organizationId,
			to: r.organization.id,
		}),
		customModels: r.many.customModel({
			from: r.providerKey.id,
			to: r.customModel.providerKeyId,
		}),
	},
	customModel: {
		providerKey: r.one.providerKey({
			from: r.customModel.providerKeyId,
			to: r.providerKey.id,
		}),
		organization: r.one.organization({
			from: r.customModel.organizationId,
			to: r.organization.id,
		}),
	},
	log: {
		project: r.one.project({
			from: r.log.projectId,
			to: r.project.id,
		}),
		apiKey: r.one.apiKey({
			from: r.log.apiKeyId,
			to: r.apiKey.id,
		}),
	},
	videoJob: {
		organization: r.one.organization({
			from: r.videoJob.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.videoJob.projectId,
			to: r.project.id,
		}),
		apiKey: r.one.apiKey({
			from: r.videoJob.apiKeyId,
			to: r.apiKey.id,
		}),
		endUserSession: r.one.endUserSession({
			from: r.videoJob.endUserSessionId,
			to: r.endUserSession.id,
		}),
		webhookDeliveryLogs: r.many.webhookDeliveryLog({
			from: r.videoJob.id,
			to: r.webhookDeliveryLog.videoJobId,
		}),
	},
	webhookDeliveryLog: {
		videoJob: r.one.videoJob({
			from: r.webhookDeliveryLog.videoJobId,
			to: r.videoJob.id,
		}),
	},
	passkey: {
		user: r.one.user({
			from: r.passkey.userId,
			to: r.user.id,
		}),
	},
	chat: {
		user: r.one.user({
			from: r.chat.userId,
			to: r.user.id,
		}),
		messages: r.many.message({
			from: r.chat.id,
			to: r.message.chatId,
		}),
		shares: r.many.chatShare({
			from: r.chat.id,
			to: r.chatShare.chatId,
		}),
		project: r.one.chatProject({
			from: r.chat.projectId,
			to: r.chatProject.id,
		}),
	},
	chatProject: {
		user: r.one.user({
			from: r.chatProject.userId,
			to: r.user.id,
		}),
		files: r.many.chatProjectFile({
			from: r.chatProject.id,
			to: r.chatProjectFile.projectId,
		}),
		chats: r.many.chat({
			from: r.chatProject.id,
			to: r.chat.projectId,
		}),
		memories: r.many.chatProjectMemory({
			from: r.chatProject.id,
			to: r.chatProjectMemory.projectId,
		}),
	},
	chatProjectMemory: {
		project: r.one.chatProject({
			from: r.chatProjectMemory.projectId,
			to: r.chatProject.id,
		}),
	},
	chatProjectFile: {
		project: r.one.chatProject({
			from: r.chatProjectFile.projectId,
			to: r.chatProject.id,
		}),
		chunks: r.many.chatProjectFileChunk({
			from: r.chatProjectFile.id,
			to: r.chatProjectFileChunk.fileId,
		}),
	},
	chatProjectFileChunk: {
		file: r.one.chatProjectFile({
			from: r.chatProjectFileChunk.fileId,
			to: r.chatProjectFile.id,
		}),
		project: r.one.chatProject({
			from: r.chatProjectFileChunk.projectId,
			to: r.chatProject.id,
		}),
	},
	chatShare: {
		chat: r.one.chat({
			from: r.chatShare.chatId,
			to: r.chat.id,
		}),
		user: r.one.user({
			from: r.chatShare.userId,
			to: r.user.id,
		}),
	},
	message: {
		chat: r.one.chat({
			from: r.message.chatId,
			to: r.chat.id,
		}),
	},
	provider: {
		modelProviderMappings: r.many.modelProviderMapping({
			from: r.provider.id,
			to: r.modelProviderMapping.providerId,
		}),
	},
	model: {
		modelProviderMappings: r.many.modelProviderMapping({
			from: r.model.id,
			to: r.modelProviderMapping.modelId,
		}),
	},
	modelProviderMapping: {
		model: r.one.model({
			from: r.modelProviderMapping.modelId,
			to: r.model.id,
		}),
		provider: r.one.provider({
			from: r.modelProviderMapping.providerId,
			to: r.provider.id,
		}),
	},
	auditLog: {
		user: r.one.user({
			from: r.auditLog.userId,
			to: r.user.id,
		}),
		organization: r.one.organization({
			from: r.auditLog.organizationId,
			to: r.organization.id,
		}),
	},
	guardrailConfig: {
		organization: r.one.organization({
			from: r.guardrailConfig.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.guardrailConfig.projectId,
			to: r.project.id,
		}),
	},
	guardrailRule: {
		organization: r.one.organization({
			from: r.guardrailRule.organizationId,
			to: r.organization.id,
		}),
		project: r.one.project({
			from: r.guardrailRule.projectId,
			to: r.project.id,
		}),
	},
	guardrailViolation: {
		organization: r.one.organization({
			from: r.guardrailViolation.organizationId,
			to: r.organization.id,
		}),
	},
	discount: {
		organization: r.one.organization({
			from: r.discount.organizationId,
			to: r.organization.id,
		}),
	},
	rateLimit: {
		organization: r.one.organization({
			from: r.rateLimit.organizationId,
			to: r.organization.id,
		}),
	},
	followUpEmail: {
		organization: r.one.organization({
			from: r.followUpEmail.organizationId,
			to: r.organization.id,
		}),
	},
	creditBalanceAlert: {
		organization: r.one.organization({
			from: r.creditBalanceAlert.organizationId,
			to: r.organization.id,
		}),
	},
	paymentFailure: {
		organization: r.one.organization({
			from: r.paymentFailure.organizationId,
			to: r.organization.id,
		}),
	},
	organizationAlertDelivery: {
		alert: r.one.organizationAlert({
			from: r.organizationAlertDelivery.alertId,
			to: r.organizationAlert.id,
		}),
	},
	organizationSkill: {
		organization: r.one.organization({
			from: r.organizationSkill.organizationId,
			to: r.organization.id,
		}),
	},
	skill: {
		user: r.one.user({
			from: r.skill.userId,
			to: r.user.id,
		}),
	},
	playgroundImageHistory: {
		user: r.one.user({
			from: r.playgroundImageHistory.userId,
			to: r.user.id,
		}),
	},
	playgroundVideoHistory: {
		user: r.one.user({
			from: r.playgroundVideoHistory.userId,
			to: r.user.id,
		}),
	},
	loungePointEvent: {
		user: r.one.user({
			from: r.loungePointEvent.userId,
			to: r.user.id,
		}),
	},
	providerCompany: {
		billingDetails: r.one.providerCompanyBillingDetails({
			from: r.providerCompany.id,
			to: r.providerCompanyBillingDetails.providerCompanyId,
		}),
		members: r.many.providerCompanyMember({
			from: r.providerCompany.id,
			to: r.providerCompanyMember.providerCompanyId,
		}),
		domains: r.many.providerCompanyDomain({
			from: r.providerCompany.id,
			to: r.providerCompanyDomain.providerCompanyId,
		}),
		claims: r.many.providerClaim({
			from: r.providerCompany.id,
			to: r.providerClaim.providerCompanyId,
		}),
		draftModels: r.many.providerDraftModel({
			from: r.providerCompany.id,
			to: r.providerDraftModel.providerCompanyId,
		}),
		modelVerifications: r.many.providerModelVerification({
			from: r.providerCompany.id,
			to: r.providerModelVerification.providerCompanyId,
		}),
		priceFilings: r.many.providerPriceFiling({
			from: r.providerCompany.id,
			to: r.providerPriceFiling.providerCompanyId,
		}),
		routingSettings: r.many.providerRoutingSettings({
			from: r.providerCompany.id,
			to: r.providerRoutingSettings.providerCompanyId,
		}),
		invites: r.many.providerCompanyInvite({
			from: r.providerCompany.id,
			to: r.providerCompanyInvite.providerCompanyId,
		}),
		routingFilings: r.many.providerRoutingFiling({
			from: r.providerCompany.id,
			to: r.providerRoutingFiling.providerCompanyId,
		}),
		apiKeys: r.many.providerCompanyApiKey({
			from: r.providerCompany.id,
			to: r.providerCompanyApiKey.providerCompanyId,
		}),
	},
	providerCompanyApiKey: {
		providerCompany: r.one.providerCompany({
			from: r.providerCompanyApiKey.providerCompanyId,
			to: r.providerCompany.id,
		}),
		creator: r.one.user({
			from: r.providerCompanyApiKey.createdBy,
			to: r.user.id,
		}),
	},
	providerCompanyApiWrite: {
		apiKey: r.one.providerCompanyApiKey({
			from: r.providerCompanyApiWrite.apiKeyId,
			to: r.providerCompanyApiKey.id,
		}),
		user: r.one.user({
			from: r.providerCompanyApiWrite.userId,
			to: r.user.id,
		}),
	},
	providerModelVerification: {
		providerCompany: r.one.providerCompany({
			from: r.providerModelVerification.providerCompanyId,
			to: r.providerCompany.id,
		}),
		draftModel: r.one.providerDraftModel({
			from: r.providerModelVerification.draftModelId,
			to: r.providerDraftModel.id,
		}),
		modelProviderMapping: r.one.modelProviderMapping({
			from: r.providerModelVerification.modelProviderMappingId,
			to: r.modelProviderMapping.id,
		}),
	},
	providerCompanyInvite: {
		providerCompany: r.one.providerCompany({
			from: r.providerCompanyInvite.providerCompanyId,
			to: r.providerCompany.id,
		}),
	},
	providerCompanyMember: {
		providerCompany: r.one.providerCompany({
			from: r.providerCompanyMember.providerCompanyId,
			to: r.providerCompany.id,
		}),
		user: r.one.user({
			from: r.providerCompanyMember.userId,
			to: r.user.id,
		}),
	},
	providerClaim: {
		providerCompany: r.one.providerCompany({
			from: r.providerClaim.providerCompanyId,
			to: r.providerCompany.id,
		}),
		certifications: r.many.providerCertification({
			from: r.providerClaim.id,
			to: r.providerCertification.providerClaimId,
		}),
		auditReports: r.many.providerAuditReport({
			from: r.providerClaim.id,
			to: r.providerAuditReport.providerClaimId,
		}),
	},
	providerAuditReport: {
		providerClaim: r.one.providerClaim({
			from: r.providerAuditReport.providerClaimId,
			to: r.providerClaim.id,
		}),
	},
	providerCertification: {
		providerClaim: r.one.providerClaim({
			from: r.providerCertification.providerClaimId,
			to: r.providerClaim.id,
		}),
	},
	providerDraftModel: {
		providerCompany: r.one.providerCompany({
			from: r.providerDraftModel.providerCompanyId,
			to: r.providerCompany.id,
		}),
		priceFilings: r.many.providerPriceFiling({
			from: r.providerDraftModel.id,
			to: r.providerPriceFiling.draftModelId,
		}),
		inferenceProofs: r.many.providerInferenceProof({
			from: r.providerDraftModel.id,
			to: r.providerInferenceProof.draftModelId,
		}),
		modelVerifications: r.many.providerModelVerification({
			from: r.providerDraftModel.id,
			to: r.providerModelVerification.draftModelId,
		}),
		imageLimitVerification: r.one.providerModelVerification({
			from: r.providerDraftModel.imageLimitVerificationId,
			to: r.providerModelVerification.id,
		}),
	},
	providerPriceFiling: {
		draftModel: r.one.providerDraftModel({
			from: r.providerPriceFiling.draftModelId,
			to: r.providerDraftModel.id,
		}),
		providerCompany: r.one.providerCompany({
			from: r.providerPriceFiling.providerCompanyId,
			to: r.providerCompany.id,
		}),
	},
	providerRoutingSettings: {
		providerCompany: r.one.providerCompany({
			from: r.providerRoutingSettings.providerCompanyId,
			to: r.providerCompany.id,
		}),
	},
	providerRoutingFiling: {
		providerCompany: r.one.providerCompany({
			from: r.providerRoutingFiling.providerCompanyId,
			to: r.providerCompany.id,
		}),
	},
}));
