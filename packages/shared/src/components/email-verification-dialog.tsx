"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";

import { onEmailNotVerified } from "@/unverified-accounts-client.js";

import { Button } from "./ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** The Better Auth client call the dialog needs, from any of our web apps. */
interface VerificationAuthClient {
	sendVerificationEmail: (input: {
		email: string;
		callbackURL: string;
	}) => Promise<{ error: { message?: string; status?: number } | null }>;
}

interface Account {
	email: string;
	hasPassword: boolean;
}

type View = "resend" | "change";

interface Progress {
	status: "idle" | "sending" | "sent" | "failed";
	text?: string;
}

const NOT_SENT = "We could not send the email. Please try again in a minute.";
const NOT_CHANGED =
	"We could not change the address. Please try again in a minute.";

async function loadAccount(apiUrl: string): Promise<Account | null> {
	const response = await fetch(`${apiUrl}/user/me`, { credentials: "include" });
	if (response.status === 401) {
		return null;
	}
	if (!response.ok) {
		throw new Error(`Loading the account failed with ${response.status}`);
	}
	const { user } = (await response.json()) as {
		user: { email: string; accounts: { providerId: string }[] };
	};
	return {
		email: user.email,
		hasPassword: user.accounts.some(
			({ providerId }) => providerId === "credential",
		),
	};
}

/** The API's own words for a refusal the user can act on. */
async function refusalMessage(response: Response): Promise<string> {
	if (response.status >= 500 && response.status !== 503) {
		return NOT_CHANGED;
	}
	try {
		const { message } = (await response.json()) as { message?: unknown };
		return typeof message === "string" ? message : NOT_CHANGED;
	} catch {
		return NOT_CHANGED;
	}
}

/**
 * Opens whenever the API refuses an action because the account's email is not
 * verified, and offers the ways on: another verification link, or a different
 * address when this one is wrong.
 */
export function EmailVerificationDialog({
	authClient,
	apiUrl,
}: {
	authClient: VerificationAuthClient;
	apiUrl: string;
}) {
	const [open, setOpen] = useState(false);
	const [view, setView] = useState<View>("resend");
	const [account, setAccount] = useState<Account | null>(null);
	const [newEmail, setNewEmail] = useState("");
	const [password, setPassword] = useState("");
	const [progress, setProgress] = useState<Progress>({ status: "idle" });

	/** Raised whenever the view starts over, so a late answer finds no reader. */
	const generation = useRef(0);

	const show = (next: View) => {
		generation.current++;
		setView(next);
		setPassword("");
		setProgress({ status: "idle" });
	};

	useEffect(
		() =>
			onEmailNotVerified(() => {
				generation.current++;
				setView("resend");
				setNewEmail("");
				setPassword("");
				setProgress({ status: "idle" });
				setOpen(true);
				// Both actions load it again when this fails.
				loadAccount(apiUrl).then(setAccount, () => setAccount(null));
			}),
		[apiUrl],
	);

	/** Runs an action that needs the account and words its failures. */
	const run = async (
		failure: string,
		action: (current: Account) => Promise<Progress>,
	) => {
		const started = generation.current;
		setProgress({ status: "sending" });
		let result: Progress;
		try {
			const current = await loadAccount(apiUrl);
			setAccount(current);
			result = current
				? await action(current)
				: {
						status: "failed",
						text: "Your session has ended. Please sign in again.",
					};
		} catch {
			result = { status: "failed", text: failure };
		}
		if (generation.current === started) {
			setProgress(result);
		}
	};

	const handleResend = () =>
		run(NOT_SENT, async ({ email }) => {
			const { error } = await authClient.sendVerificationEmail({
				email,
				callbackURL: `${window.location.origin}${window.location.pathname}${window.location.search}`,
			});
			return error
				? { status: "failed", text: error.message ?? NOT_SENT }
				: { status: "sent", text: `We sent a new link to ${email}.` };
		});

	const handleChange = (event: FormEvent) => {
		event.preventDefault();
		void run(NOT_CHANGED, async (current) => {
			const email = newEmail.trim();
			if (email.toLowerCase() === current.email.toLowerCase()) {
				return {
					status: "failed",
					text: "That is already the address of your account.",
				};
			}
			const response = await fetch(`${apiUrl}/user/me`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email,
					...(current.hasPassword && { currentPassword: password }),
				}),
			});
			return response.ok
				? {
						status: "sent",
						text: `Check ${email} for a confirmation link. Once you open it, sign in again to continue.`,
					}
				: { status: "failed", text: await refusalMessage(response) };
		});
	};

	const busy = progress.status === "sending" || progress.status === "sent";
	const status = (
		<p
			role="status"
			className={
				progress.status === "failed"
					? "text-sm text-destructive"
					: "text-sm text-muted-foreground"
			}
		>
			{progress.text}
		</p>
	);

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogContent>
				{view === "resend" ? (
					<>
						<DialogHeader>
							<DialogTitle>Verify your email address</DialogTitle>
							<DialogDescription className="break-words">
								To continue, open the verification link in your inbox
								{account ? (
									<>
										{" at "}
										<strong className="font-medium text-foreground">
											{account.email}
										</strong>
									</>
								) : null}
								. If you cannot find it, we can send a new one.
							</DialogDescription>
						</DialogHeader>
						{status}
						<DialogFooter>
							<Button variant="outline" onClick={() => show("change")}>
								Change email address
							</Button>
							<Button onClick={handleResend} disabled={busy}>
								{progress.status === "sending"
									? "Sending..."
									: progress.status === "sent"
										? "Email sent"
										: "Resend verification email"}
							</Button>
						</DialogFooter>
					</>
				) : (
					<form onSubmit={handleChange} className="grid gap-4">
						<DialogHeader>
							<DialogTitle>Change your email address</DialogTitle>
							<DialogDescription>
								We send a confirmation link to the new address. Your account
								changes only once you open it.
							</DialogDescription>
						</DialogHeader>
						<div className="grid gap-2">
							<Label htmlFor="verification-new-email">New email address</Label>
							<Input
								id="verification-new-email"
								type="email"
								autoComplete="email"
								required
								value={newEmail}
								onChange={(event) => setNewEmail(event.target.value)}
							/>
						</div>
						{account?.hasPassword !== false && (
							<div className="grid gap-2">
								<Label htmlFor="verification-password">Current password</Label>
								<Input
									id="verification-password"
									type="password"
									autoComplete="current-password"
									required={account?.hasPassword}
									value={password}
									onChange={(event) => setPassword(event.target.value)}
								/>
							</div>
						)}
						{status}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => show("resend")}
							>
								Back
							</Button>
							<Button type="submit" disabled={busy}>
								{progress.status === "sending"
									? "Sending..."
									: progress.status === "sent"
										? "Email sent"
										: "Send confirmation link"}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
