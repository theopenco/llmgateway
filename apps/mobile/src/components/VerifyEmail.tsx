import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { AppState, Text, View } from "react-native";

import { api } from "@/api/client";
import { auth } from "@/auth/session";
import { toast } from "@/components/Toast";
import { Button, Card, ErrorNotice, Icon, styles } from "@/components/ui";
import { config } from "@/config";

/** Asks new members to confirm their address, which some models require. */
export function VerifyEmail() {
	const user = api.useQuery("get", "/user/me", {});
	const member = user.data?.user;
	const waiting = member?.emailVerified === false;
	const { refetch } = user;
	useEffect(() => {
		if (!waiting) {
			return;
		}
		// People confirm in Mail or Safari, then come back here.
		const subscription = AppState.addEventListener("change", (state) => {
			if (state === "active") {
				void refetch();
			}
		});
		return () => subscription.remove();
	}, [refetch, waiting]);
	const send = useMutation({
		mutationFn: async (email: string) => {
			const result = await auth.sendVerificationEmail({
				email,
				callbackURL: config.webUrl,
			});
			if (result.error) {
				throw new Error(
					result.error.message ?? "Could not send the email. Try again.",
				);
			}
		},
		onSuccess: () => toast("Email sent", "mail"),
	});
	if (!member || !waiting) {
		return null;
	}
	return (
		<Card>
			<View style={[styles.row, { gap: 10 }]}>
				<Icon name="mail" size={19} color="gold" weight="medium" />
				<Text style={[styles.label, { flex: 1 }]}>Confirm your email</Text>
			</View>
			<Text style={styles.muted}>
				Open the link we sent to {member.email} to finish setting up your
				account.
			</Text>
			<ErrorNotice error={send.error} />
			<View style={styles.wrap}>
				<Button
					title="Send it again"
					secondary
					compact
					busy={send.isPending}
					onPress={() => send.mutate(member.email)}
				/>
				<Button
					title="I confirmed it"
					quiet
					compact
					busy={user.isRefetching}
					onPress={() => void refetch()}
				/>
			</View>
		</Card>
	);
}
