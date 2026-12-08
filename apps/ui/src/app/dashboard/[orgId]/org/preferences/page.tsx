"use client";

import { DeleteOrganizationSettings } from "@/components/settings/delete-organization-settings";
import { NotificationChannelsSettings } from "@/components/settings/notification-channels-settings";
import { OrganizationIdSettings } from "@/components/settings/organization-id-settings";
import { OrganizationLogoSettings } from "@/components/settings/organization-logo-settings";
import { OrganizationNameSettings } from "@/components/settings/organization-name-settings";
import { OrganizationWebSearchSettings } from "@/components/settings/organization-web-search-settings";
import { ProviderKeyAlertsSettings } from "@/components/settings/provider-key-alerts-settings";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export default function PreferencesPage() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="space-y-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Preferences</h2>
					</div>
					<Card>
						<CardHeader>
							<CardTitle>Organization ID</CardTitle>
							<CardDescription>
								Use this ID when referencing your organization in the API or
								with support.
							</CardDescription>
						</CardHeader>
						<CardContent>
							<OrganizationIdSettings />
						</CardContent>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle>Organization Name</CardTitle>
							<CardDescription>
								Manage your organization's name.
							</CardDescription>
						</CardHeader>
						<CardContent className="space-y-6">
							<OrganizationNameSettings />
						</CardContent>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle>Organization Logo</CardTitle>
							<CardDescription>
								Manage your organization's logo.
							</CardDescription>
						</CardHeader>
						<CardContent className="space-y-6">
							<OrganizationLogoSettings />
						</CardContent>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle>Notification Channels</CardTitle>
							<CardDescription>
								Where organization-wide alerts, such as compliance alerts, are
								posted in addition to in-app and email notifications.
							</CardDescription>
						</CardHeader>
						<CardContent>
							<NotificationChannelsSettings />
						</CardContent>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle>Provider Key Alerts</CardTitle>
							<CardDescription>
								Tell owners and admins when your own provider keys or the LLM
								Gateway credentials serving your credit traffic start failing,
								for example after a key was revoked, ran out of quota, or lost
								access to a model.
							</CardDescription>
						</CardHeader>
						<CardContent>
							<ProviderKeyAlertsSettings />
						</CardContent>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle>Web Search</CardTitle>
							<CardDescription>
								The search engine LLM Gateway runs for models whose provider has
								no native web search.
							</CardDescription>
						</CardHeader>
						<CardContent>
							<OrganizationWebSearchSettings />
						</CardContent>
					</Card>
					<Card className="border-destructive/20">
						<CardHeader>
							<CardTitle className="text-destructive">Danger Zone</CardTitle>
							<CardDescription>
								Irreversible and destructive actions
							</CardDescription>
						</CardHeader>
						<CardContent>
							<DeleteOrganizationSettings />
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
