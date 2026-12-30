import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Text, View } from "react-native";

import { api } from "@/api/client";
import { supportEmail } from "@/api/reports";
import { signOut } from "@/auth/session";
import { AppearancePicker } from "@/components/AppearancePicker";
import { ChatSettings } from "@/components/ChatSettings";
import { Membership } from "@/components/Membership";
import {
	Avatar,
	ErrorNotice,
	ListRow,
	ListSection,
	LoungeMark,
	Screen,
	styles,
} from "@/components/ui";
import { config } from "@/config";
import NativeLoungeDevice from "@/native/NativeLoungeDevice";

import { formatNumber } from "@llmgateway/shared/number-format";

export type SettingsRoute =
	| "Points"
	| "Leaderboard"
	| "Connectors"
	| "Skills"
	| "SharedConversations"
	| "Workspaces"
	| "Privacy"
	| "DeleteAccount";

const version = NativeLoungeDevice.appVersion();
const helpUrl = "https://docs.llmgateway.io/learn/playground";

export function Settings({
	onSignedOut,
	onNavigate,
}: {
	onSignedOut: () => void;
	onNavigate: (route: SettingsRoute) => void;
}) {
	const [chatSettings, setChatSettings] = useState(false);
	const user = api.useQuery("get", "/user/me", {});
	const points = api.useQuery("get", "/lounge/points/me", {});
	const member = user.data?.user;
	const stats = points.data?.stats;
	const logout = useMutation({ mutationFn: signOut, onSuccess: onSignedOut });
	const open = useMutation({
		mutationFn: (url: string) => Linking.openURL(url),
	});
	return (
		<Screen>
			<View style={{ alignItems: "center", gap: 10, paddingVertical: 6 }}>
				<Avatar name={member?.name} size={76} />
				<View style={{ alignItems: "center" }}>
					<Text role="heading" style={styles.title}>
						{member?.name ?? "Your account"}
					</Text>
					<Text selectable style={styles.muted}>
						{member?.email}
					</Text>
				</View>
			</View>
			<ErrorNotice
				error={user.error}
				retryLabel="Retry loading profile"
				onRetry={() => void user.refetch()}
			/>
			<Membership />
			<ListSection title="Your Lounge">
				<ListRow
					icon="trophy"
					title="Points and profile"
					value={
						stats
							? `${formatNumber(stats.totalPoints)} · ${stats.levelTitle}`
							: undefined
					}
					onPress={() => onNavigate("Points")}
				/>
				<ListRow
					icon="users"
					title="Leaderboard"
					onPress={() => onNavigate("Leaderboard")}
				/>
				<ListRow
					icon="link"
					title="Shared conversations"
					onPress={() => onNavigate("SharedConversations")}
				/>
				<ListRow
					icon="building"
					title="Workspaces"
					onPress={() => onNavigate("Workspaces")}
				/>
			</ListSection>
			<ListSection title="Chat">
				<ListRow
					icon="sliders"
					title="Chat settings"
					onPress={() => setChatSettings(true)}
				/>
				<ListRow
					icon="connectors"
					title="Connected apps"
					accessibilityLabel="Connectors"
					onPress={() => onNavigate("Connectors")}
				/>
				<ListRow
					icon="skills"
					title="Skills"
					onPress={() => onNavigate("Skills")}
				/>
			</ListSection>
			<View style={{ gap: 8 }}>
				<Text role="heading" style={[styles.eyebrow, { paddingHorizontal: 4 }]}>
					Appearance
				</Text>
				<AppearancePicker />
			</View>
			<ListSection title="Privacy and help">
				<ListRow
					icon="lock"
					title="Privacy and safety"
					onPress={() => onNavigate("Privacy")}
				/>
				<ListRow
					icon="help"
					title="Help"
					onPress={() => open.mutate(helpUrl)}
				/>
				<ListRow
					icon="mail"
					title="Contact support"
					subtitle={supportEmail}
					onPress={() =>
						open.mutate(
							`mailto:${supportEmail}?subject=${encodeURIComponent("The Lounge for iOS")}`,
						)
					}
				/>
				<ListRow
					icon="document"
					title="Terms of Use"
					onPress={() => open.mutate(`${config.accountUrl}/legal/terms`)}
				/>
				<ListRow
					icon="shield"
					title="Privacy Policy"
					onPress={() => open.mutate(`${config.accountUrl}/legal/privacy`)}
				/>
			</ListSection>
			<ErrorNotice error={logout.error ?? open.error} />
			<ListSection>
				<ListRow
					icon="leave"
					title="Sign out"
					chevron={false}
					disabled={logout.isPending}
					onPress={() => logout.mutate()}
				/>
				<ListRow
					icon="trash"
					title="Delete account"
					tint="error"
					onPress={() => onNavigate("DeleteAccount")}
				/>
			</ListSection>
			<View style={{ alignItems: "center", gap: 6, paddingTop: 6 }}>
				<LoungeMark size={26} color="muted" />
				<Text style={styles.caption}>The Lounge {version}</Text>
			</View>
			<ChatSettings
				visible={chatSettings}
				onClose={() => setChatSettings(false)}
			/>
		</Screen>
	);
}
