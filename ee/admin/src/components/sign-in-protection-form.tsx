"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

import type { SignInProtection } from "@/lib/admin-settings";

type Modes = SignInProtection["stored"];
type Field =
	| "accountLimit"
	| "brake"
	| "verification"
	| "newDeviceAlerts"
	| "reservedDomains"
	| "unverifiedActions"
	| "unverifiedKeys";
const booleanFields: Field[] = ["newDeviceAlerts", "reservedDomains"];

const fields: {
	key: Field;
	label: string;
	env?: string;
	options: Record<string, string>;
}[] = [
	{
		key: "brake",
		label: "Brake on failure spikes",
		env: "SIGN_IN_BRAKE",
		options: {
			off: "Off (default)",
			auto: "Auto — proof of work for unknown clients during a spike",
			always: "Always — proof of work for every unknown client",
		},
	},
	{
		key: "accountLimit",
		label: "Failed sign-ins per account",
		env: "SIGN_IN_ACCOUNT_LIMIT",
		options: {
			off: "Off (default)",
			monitor: "Monitor — log what would be blocked",
			enforce: "Enforce — back off unknown clients after 5 attempts",
		},
	},
	{
		key: "verification",
		label: "Email verification before sign-in",
		env: "SIGN_IN_EMAIL_VERIFICATION",
		options: {
			off: "Off (default)",
			new: "New accounts — created from now on",
			all: "All unverified accounts — asked at next password sign-in",
		},
	},
	{
		key: "unverifiedActions",
		label: "Unverified accounts: dashboard and Lounge actions",
		options: {
			off: "Off (default)",
			monitor: "Monitor — log what “All unverified accounts” would refuse",
			new: "New accounts — read-only until verified, if created from now on",
			all: "All unverified accounts — read-only until verified, signed-in ones too",
		},
	},
	{
		key: "unverifiedKeys",
		label:
			"Unverified accounts: requests on their existing API keys and in the Lounge",
		options: {
			off: "Keep working (default)",
			monitor: "Monitor — log what would be refused",
			enforce: "Refuse until the account or an owner is verified",
		},
	},
	{
		key: "newDeviceAlerts",
		label: "Email the owner on a new device or network",
		env: "SIGN_IN_NEW_DEVICE_ALERTS",
		options: { false: "Off (default)", true: "On" },
	},
	{
		key: "reservedDomains",
		label:
			"Own-domain sign-up needs allowlisted staff, or a pending invite on hosted deployments",
		env: "SIGNUP_RESERVED_EMAIL_DOMAINS",
		options: { false: "Off (default)", true: "On" },
	},
];

interface SignInProtectionFormProps {
	settings: SignInProtection;
}

export function SignInProtectionForm({ settings }: SignInProtectionFormProps) {
	const router = useRouter();
	const readOnly = !canWrite(useAdminRole());
	const $api = useApi();
	const [saved, setSaved] = useState(false);
	const mutation = $api.useMutation(
		"put",
		"/admin/settings/sign-in-protection",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setSaved(true);
				router.refresh();
			},
		},
	);
	const error = mutation.isError
		? apiErrorMessage(mutation.error, "Failed to update sign-in protection.")
		: null;

	const handleChange = (key: Field, value: string) => {
		setSaved(false);
		const body: Partial<
			Omit<Modes, "verificationSince" | "unverifiedActionsSince">
		> = booleanFields.includes(key)
			? { [key]: value === "true" }
			: { [key]: value };
		mutation.mutate({ body });
	};

	return (
		<div className="flex flex-col gap-4">
			{fields.map(({ key, label, env, options }) => {
				const override = settings.envOverrides[key];
				const inactive =
					(key === "verification" && !settings.hosted) ||
					(key.startsWith("unverified") && !settings.canVerifyEmails);
				return (
					<div key={key} className="flex flex-col gap-2">
						<Label htmlFor={`sign-in-${key}`}>{label}</Label>
						<Select
							value={String(settings.stored[key])}
							disabled={mutation.isPending || readOnly}
							onValueChange={(value) => handleChange(key, value)}
						>
							<SelectTrigger id={`sign-in-${key}`} className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{Object.entries(options).map(([value, text]) => (
									<SelectItem key={value} value={value}>
										{text}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						{override !== undefined && (
							<p className="text-sm text-muted-foreground">
								Overridden by <code>{env}</code>, set to{" "}
								<code>{String(override)}</code>.
							</p>
						)}
						{inactive && (
							<p className="text-sm text-muted-foreground">
								Needs the hosted mail setup; this deployment ignores it.
							</p>
						)}
					</div>
				);
			})}
			<p className="text-sm text-muted-foreground">
				Domains reserved when on:{" "}
				{settings.reservedSignupDomains.length
					? settings.reservedSignupDomains.join(", ")
					: "none"}{" "}
				(<code>SIGNUP_RESERVED_EMAIL_DOMAINS</code>, else the cookie domain).
			</p>
			{error && <p className="text-sm text-destructive">{error}</p>}
			{saved && !error && (
				<p className="text-sm text-muted-foreground">Saved.</p>
			)}
		</div>
	);
}
