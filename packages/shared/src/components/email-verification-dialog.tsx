"use client";

import { useEffect, useState } from "react";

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

/** The Better Auth client calls the dialog needs, from any of our web apps. */
interface VerificationAuthClient {
	getSession: () => Promise<{
		data: { user: { email: string } } | null;
	}>;
	sendVerificationEmail: (input: {
		email: string;
		callbackURL: string;
	}) => Promise<{ error: { message?: string } | null }>;
}

interface SendState {
	status: "idle" | "sending" | "sent" | "failed";
	text?: string;
}

/**
 * Opens whenever the API refuses an action because the account's email is not
 * verified, and offers the one way on: another verification link.
 */
export function EmailVerificationDialog({
	authClient,
}: {
	authClient: VerificationAuthClient;
}) {
	const [open, setOpen] = useState(false);
	const [send, setSend] = useState<SendState>({ status: "idle" });

	useEffect(
		() =>
			onEmailNotVerified(() => {
				setSend({ status: "idle" });
				setOpen(true);
			}),
		[],
	);

	const handleResend = async () => {
		setSend({ status: "sending" });
		try {
			const { data } = await authClient.getSession();
			if (!data) {
				setSend({
					status: "failed",
					text: "Your session has ended. Please sign in again.",
				});
				return;
			}
			const { email } = data.user;
			const { error } = await authClient.sendVerificationEmail({
				email,
				callbackURL: `${window.location.origin}${window.location.pathname}${window.location.search}`,
			});
			setSend(
				error
					? {
							status: "failed",
							text:
								error.message ??
								"We could not send the email. Please try again in a minute.",
						}
					: { status: "sent", text: `We sent a new link to ${email}.` },
			);
		} catch {
			setSend({
				status: "failed",
				text: "We could not send the email. Please try again in a minute.",
			});
		}
	};

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Verify your email address</DialogTitle>
					<DialogDescription>
						Open the link we sent to your inbox to continue. If you cannot find
						it, we can send a new one.
					</DialogDescription>
				</DialogHeader>
				<p
					role="status"
					className={
						send.status === "failed"
							? "text-sm text-destructive"
							: "text-sm text-muted-foreground"
					}
				>
					{send.text}
				</p>
				<DialogFooter>
					<Button
						onClick={handleResend}
						disabled={send.status === "sending" || send.status === "sent"}
					>
						{send.status === "sending"
							? "Sending..."
							: send.status === "sent"
								? "Email sent"
								: "Resend verification email"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
