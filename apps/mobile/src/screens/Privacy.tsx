import { useMutation } from "@tanstack/react-query";
import { Alert, Linking, Text } from "react-native";

import { AIDisclosure } from "@/components/AIConsent";
import { toast } from "@/components/Toast";
import {
	Button,
	ErrorNotice,
	ListRow,
	ListSection,
	Screen,
	styles,
	SwitchRow,
} from "@/components/ui";
import { config } from "@/config";
import { withdrawAISharing } from "@/lib/ai-consent";
import { showHiddenItems, unblockPerson, useSafety } from "@/lib/safety";

/** What is shared with AI companies, and who is hidden from view. */
export function Privacy() {
	const safety = useSafety();
	const open = useMutation({
		mutationFn: (page: string) =>
			Linking.openURL(`${config.accountUrl}/${page}`),
	});
	return (
		<Screen>
			<Text style={styles.muted}>
				The Lounge needs to send what you share here to AI companies. Turn this
				off to stop; you can allow it again whenever you like.
			</Text>
			<ListSection>
				<SwitchRow
					icon="sparkles"
					title="Share with AI providers"
					subtitle="Needed for chat, studios, and voice."
					testID="ai-sharing-switch"
					value
					onValueChange={() =>
						Alert.alert(
							"Stop sharing with AI providers?",
							"Chat, studios, and voice will be unavailable until you allow it again. What you already made stays in your account.",
							[
								{ text: "Keep sharing", style: "cancel" },
								{
									text: "Stop sharing",
									style: "destructive",
									onPress: withdrawAISharing,
								},
							],
						)
					}
				/>
			</ListSection>
			<AIDisclosure />
			<ListSection
				title="Blocked people"
				footer="People you block are hidden from leaderboards on this device. Report someone from the leaderboard to have our team review their account."
			>
				{safety.people.length === 0 ? (
					<ListRow icon="block" title="You have not blocked anyone" />
				) : (
					safety.people.map((username) => (
						<ListRow
							key={username}
							icon="block"
							title={`@${username}`}
							trailing={
								<Button
									title="Unblock"
									accessibilityLabel={`Unblock @${username}`}
									secondary
									compact
									onPress={() => {
										unblockPerson(username);
										toast(`Unblocked @${username}`);
									}}
								/>
							}
						/>
					))
				)}
			</ListSection>
			{safety.items.length > 0 && (
				<ListSection title="Hidden after a report">
					<ListRow
						icon="visible"
						title={`Show ${safety.items.length} hidden ${safety.items.length === 1 ? "item" : "items"}`}
						onPress={() => {
							showHiddenItems();
							toast("Hidden items are visible again");
						}}
					/>
				</ListSection>
			)}
			<ListSection title="Rules">
				<ListRow
					icon="document"
					title="Terms of Use"
					onPress={() => open.mutate("legal/terms")}
				/>
				<ListRow
					icon="flag"
					title="Report abuse on the web"
					onPress={() => open.mutate("report-abuse")}
				/>
			</ListSection>
			<ErrorNotice error={open.error} />
		</Screen>
	);
}
