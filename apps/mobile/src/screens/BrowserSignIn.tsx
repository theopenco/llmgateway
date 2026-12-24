import { useMutation } from "@tanstack/react-query";
import { Text, View } from "react-native";

import { completeBrowserSignIn } from "@/auth/browser-sign-in";
import { Lobby } from "@/components/Lobby";
import { Button, Card, ErrorNotice, Screen, styles } from "@/components/ui";
import { fonts } from "@/lib/theme";

import type { BrowserSignInRequest } from "@/auth/browser-sign-in";

export function BrowserSignIn({
	request,
	signal,
	onSignedIn,
	onCancel,
	onRestart,
}: {
	request: BrowserSignInRequest;
	signal: AbortSignal;
	onSignedIn: (token: string) => void;
	onCancel: () => void;
	onRestart: () => void;
}) {
	const finish = useMutation({
		mutationFn: () => completeBrowserSignIn(request, signal),
		onSuccess: (token) => onSignedIn(token),
	});
	return (
		<Screen fullScreen width={480} contentStyle={{ paddingTop: 10 }}>
			<Lobby
				compact
				headline="Single sign-on"
				message="Sign in with your organization on the LLM Gateway website, then come back here."
			/>
			<Card style={{ alignItems: "center", paddingVertical: 24 }}>
				<Text style={styles.muted}>
					Approve only if the browser shows this code
				</Text>
				<Text
					selectable
					testID="browser-sign-in-code"
					accessibilityLabel={`Sign-in code: ${request.userCode}`}
					style={[
						styles.display,
						{ fontFamily: fonts.mono, fontWeight: "700", letterSpacing: 2 },
					]}
				>
					{request.userCode.slice(0, 4)}–{request.userCode.slice(4)}
				</Text>
			</Card>
			<ErrorNotice error={finish.error} />
			<View style={{ gap: 10 }}>
				{!finish.error && (
					<Button
						title="Continue in browser"
						busy={finish.isPending}
						onPress={() => finish.mutate()}
					/>
				)}
				<Button
					title="Get a new code"
					secondary
					disabled={finish.isPending}
					onPress={onRestart}
				/>
				<Button title="Cancel sign-in" quiet onPress={onCancel} />
			</View>
		</Screen>
	);
}
