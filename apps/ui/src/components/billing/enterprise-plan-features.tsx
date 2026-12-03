import { Check, Lock } from "lucide-react";

import { ContactSalesLink } from "@/components/contact-sales";
import { hasEnterpriseFeature } from "@/lib/enterprise-feature-access";

import {
	ENTERPRISE_FEATURE_DETAILS,
	ENTERPRISE_FEATURES,
} from "@llmgateway/shared/enterprise-features";

import type { Organization } from "@/lib/types";

// Tied to the enterprise plan itself; not toggled per feature. Seat, project
// and API-key counts show the org's admin override when one is set.
function enterprisePlanLimits(organization: Organization): string[] {
	return [
		"Dedicated support & SLA",
		"Volume pricing",
		"Enterprise rate limits",
		`Up to ${organization.seats ?? 100} seats`,
		`Up to ${organization.projectLimit ?? 250} projects`,
		`Up to ${organization.apiKeyLimit ?? 500} API keys`,
		"Exempt from spend caps",
	];
}

export function EnterprisePlanFeatures({
	organization,
}: {
	organization: Organization;
}) {
	const included = ENTERPRISE_FEATURES.filter((feature) =>
		hasEnterpriseFeature(organization, feature),
	);
	const locked = ENTERPRISE_FEATURES.filter(
		(feature) => !hasEnterpriseFeature(organization, feature),
	);

	return (
		<div className="space-y-4 rounded-lg border p-4">
			<h4 className="font-medium">Enterprise plan</h4>
			<ul className="grid grid-cols-1 gap-2 text-sm md:grid-cols-2">
				{included.map((feature) => (
					<li key={feature} className="flex items-start gap-2">
						<Check
							aria-hidden
							className="mt-0.5 size-4 shrink-0 text-green-600"
						/>
						<span>
							{ENTERPRISE_FEATURE_DETAILS[feature].label}
							<span className="block text-xs text-muted-foreground">
								{ENTERPRISE_FEATURE_DETAILS[feature].description}
							</span>
						</span>
					</li>
				))}
				{locked.map((feature) => (
					<li
						key={feature}
						className="flex items-start gap-2 text-muted-foreground"
					>
						<Lock aria-hidden className="mt-0.5 size-4 shrink-0" />
						<span>
							{ENTERPRISE_FEATURE_DETAILS[feature].label}
							<ContactSalesLink className="block text-xs text-primary underline-offset-4 hover:underline" />
						</span>
					</li>
				))}
			</ul>
			<div className="space-y-2 border-t pt-4">
				<h5 className="text-sm font-medium">Always included</h5>
				<ul className="grid grid-cols-1 gap-2 text-sm md:grid-cols-2">
					{enterprisePlanLimits(organization).map((limit) => (
						<li key={limit} className="flex items-center gap-2">
							<Check aria-hidden className="size-4 shrink-0 text-green-600" />
							{limit}
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}
