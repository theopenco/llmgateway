import {
	NavigationContainer,
	useNavigationContainerRef,
	DarkTheme,
	DefaultTheme,
} from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Keyboard, useColorScheme, useWindowDimensions } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { queryClient } from "@/api/client";
import { clearSession, restoreSession, signOut } from "@/auth/session";
import { AIConsentGate } from "@/components/AIConsent";
import { Drawer } from "@/components/Drawer";
import { Sidebar } from "@/components/Sidebar";
import { ToastHost } from "@/components/Toast";
import { ErrorNotice, IconButton, Loading, Screen } from "@/components/ui";
import { VoiceCallsProvider } from "@/components/VoiceCallsProvider";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { usePalette } from "@/lib/colors";
import { fonts, splitViewWidth } from "@/lib/theme";
import { AudioStudio } from "@/screens/AudioStudio";
import { Canvas } from "@/screens/Canvas";
import { Comparison } from "@/screens/Comparison";
import { Connectors } from "@/screens/Connectors";
import { Conversation } from "@/screens/Conversation";
import { DecisionStudio } from "@/screens/DecisionStudio";
import { DeleteAccount } from "@/screens/DeleteAccount";
import { Escape } from "@/screens/Escape";
import { EscapeLeaderboard } from "@/screens/EscapeLeaderboard";
import { EscapeReplay } from "@/screens/EscapeReplay";
import { EscapeRuns } from "@/screens/EscapeRuns";
import { GroupConversation } from "@/screens/GroupConversation";
import { History } from "@/screens/History";
import { ImageStudio } from "@/screens/ImageStudio";
import { Leaderboard } from "@/screens/Leaderboard";
import { Points } from "@/screens/Points";
import { Privacy } from "@/screens/Privacy";
import { ProjectDetail } from "@/screens/ProjectDetail";
import { Projects } from "@/screens/Projects";
import { Settings } from "@/screens/Settings";
import { SharedConversations } from "@/screens/SharedConversations";
import { SignIn } from "@/screens/SignIn";
import { Skills } from "@/screens/Skills";
import { Transcription } from "@/screens/Transcription";
import { VideoStudio } from "@/screens/VideoStudio";
import { VoiceCalls } from "@/screens/VoiceCalls";
import { Workspaces } from "@/screens/Workspaces";

import type { ActiveSkill } from "@/api/chat-context";
import type { Workspace } from "@/lib/workspace";

// Navigation route maps must be type aliases to preserve their exact keys.
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
type Routes = {
	Home: undefined;
	Canvas: undefined;
	Escape: undefined;
	EscapeRuns: undefined;
	EscapeReplay: { id: string };
	EscapeLeaderboard: undefined;
	ImageStudio: { prompt?: string } | undefined;
	VideoStudio: undefined;
	AudioStudio: undefined;
	DecisionStudio: undefined;
	Transcription: undefined;
	VoiceCalls: undefined;
	Workspaces: undefined;
	Chat: {
		id?: string;
		knowledgeProjectId?: string;
		skill?: ActiveSkill;
		single?: boolean;
	};
	Comparison: { id?: string } | undefined;
	ProjectDetail: { id: string };
	History: undefined;
	SharedConversations: undefined;
	GroupConversation: undefined;
	Projects: undefined;
	Skills: undefined;
	Connectors: undefined;
	Settings: undefined;
	Points: undefined;
	Privacy: undefined;
	Leaderboard: undefined;
	DeleteAccount: undefined;
};
const Stack = createNativeStackNavigator<Routes>();

function Lounge({
	onSignedOut,
	workspace,
}: {
	onSignedOut: () => void;
	workspace: Workspace;
}) {
	const scheme = useColorScheme();
	const { width } = useWindowDimensions();
	const navigationRef = useNavigationContainerRef<Routes>();
	const [menuOpen, setMenuOpen] = useState(false);
	const [homeKey, setHomeKey] = useState(0);
	const [route, setRoute] = useState<{ name: string; chatId?: string }>({
		name: "Home",
	});
	const colors = usePalette();
	const split = width >= splitViewWidth;
	const baseTheme = scheme === "dark" ? DarkTheme : DefaultTheme;
	const theme = {
		...baseTheme,
		colors: {
			...baseTheme.colors,
			background: colors.background,
			card: colors.background,
			text: colors.text,
			primary: colors.gold,
			border: colors.subtle,
		},
	};
	const { organizationId, projectId, voice } = workspace;
	const voiceName =
		voice.organizationId === organizationId ? undefined : voice.name;
	const newChat = () => {
		setMenuOpen(false);
		setHomeKey((value) => value + 1);
		navigationRef.resetRoot({ index: 0, routes: [{ name: "Home" }] });
	};
	const follow = () => {
		const current = navigationRef.getCurrentRoute();
		setRoute({
			name: current?.name ?? "Home",
			chatId:
				current?.name === "Chat"
					? (current.params as Routes["Chat"] | undefined)?.id
					: undefined,
		});
	};
	const openMenu = () => {
		Keyboard.dismiss();
		setMenuOpen(true);
	};
	const chatHeader = {
		title: "",
		...(!split && {
			headerLeft: () => (
				<IconButton
					name="menu"
					accessibilityLabel="Open sidebar"
					onPress={openMenu}
				/>
			),
		}),
	};
	return (
		<VoiceCallsProvider
			key={organizationId}
			organizationId={voice.organizationId}
			projectId={voice.projectId}
		>
			<Drawer
				open={menuOpen}
				onOpenChange={(open) => (open ? openMenu() : setMenuOpen(false))}
				swipeToOpen={route.name === "Home"}
				sidebar={
					<Sidebar
						active={menuOpen || split}
						closable={!split}
						currentChatId={route.chatId}
						workspace={workspace}
						onClose={() => setMenuOpen(false)}
						onNewChat={newChat}
						onChat={(id) => {
							setMenuOpen(false);
							navigationRef.navigate("Chat", { id });
						}}
						onNavigate={(next) => {
							setMenuOpen(false);
							navigationRef.navigate(next, undefined, { pop: true });
						}}
					/>
				}
			>
				<NavigationContainer
					ref={navigationRef}
					theme={theme}
					key={organizationId}
					onReady={follow}
					onStateChange={follow}
				>
					<Stack.Navigator
						screenOptions={{
							headerShadowVisible: false,
							headerBackButtonDisplayMode: "minimal",
							headerTintColor: colors.text,
							headerTitleStyle: {
								fontFamily: fonts.display,
								fontSize: 19,
								color: colors.text,
							},
							statusBarStyle: scheme === "dark" ? "light" : "dark",
							contentStyle: { backgroundColor: colors.background },
						}}
					>
						<Stack.Screen name="Home" options={chatHeader}>
							{({ navigation }) => (
								<Conversation
									key={homeKey}
									organizationId={organizationId}
									projectId={projectId}
									onVoice={() => navigation.navigate("VoiceCalls")}
									onNewChat={newChat}
									onCompare={() => navigation.navigate("Comparison")}
									onManageSkills={() => navigation.navigate("Skills")}
									onPicture={(prompt) =>
										navigation.navigate("ImageStudio", { prompt })
									}
									onOpenChat={(id) =>
										navigation.push("Chat", { id, single: true })
									}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Chat" options={{ title: "" }}>
							{({ route: current, navigation }) => (
								<Conversation
									key={
										current.params.id ??
										current.params.knowledgeProjectId ??
										"new"
									}
									chatId={current.params.id}
									onVoice={() => navigation.navigate("VoiceCalls")}
									onNewChat={newChat}
									onManageSkills={() => navigation.navigate("Skills")}
									single={current.params.single}
									onOpenChat={(id, exit) =>
										exit
											? navigation.replace("Chat", { id })
											: navigation.push("Chat", { id, single: true })
									}
									knowledgeProjectId={current.params.knowledgeProjectId}
									skill={current.params.skill}
									organizationId={organizationId}
									projectId={projectId}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Comparison" options={{ title: "Compare" }}>
							{({ route: current, navigation }) => (
								<Comparison
									key={current.params?.id ?? "new"}
									chatId={current.params?.id}
									onManageSkills={() => navigation.navigate("Skills")}
									organizationId={organizationId}
									projectId={projectId}
									onOpenChat={(id, exit) =>
										exit
											? navigation.replace("Chat", { id })
											: navigation.push("Chat", { id, single: true })
									}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="History" options={{ title: "Conversations" }}>
							{({ navigation }) => (
								<History
									organizationId={organizationId}
									onChat={(id) => navigation.navigate("Chat", { id })}
									onNewChat={newChat}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="SharedConversations"
							options={{ title: "Shared conversations" }}
						>
							{({ navigation }) => (
								<SharedConversations
									organizationId={organizationId}
									onChat={(id) => navigation.navigate("Chat", { id })}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Projects">
							{({ navigation }) => (
								<Projects
									organizationId={organizationId}
									onProject={(id) =>
										navigation.navigate("ProjectDetail", { id })
									}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="ProjectDetail" options={{ title: "Project" }}>
							{({ route: current, navigation }) => (
								<ProjectDetail
									id={current.params.id}
									billingProjectId={projectId}
									onChat={(id) => navigation.navigate("Chat", { id })}
									onNewChat={() =>
										navigation.navigate("Chat", {
											knowledgeProjectId: current.params.id,
										})
									}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="GroupConversation"
							options={{ title: "Group discussion" }}
						>
							{() => <GroupConversation projectId={projectId} />}
						</Stack.Screen>
						<Stack.Screen
							name="ImageStudio"
							options={{ title: "Image Studio" }}
						>
							{({ route: current }) => (
								<ImageStudio
									key={current.params?.prompt ?? "studio"}
									initialPrompt={current.params?.prompt}
									organizationId={organizationId}
									projectId={projectId}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="VideoStudio"
							options={{ title: "Video Studio" }}
						>
							{() => (
								<VideoStudio
									organizationId={organizationId}
									projectId={projectId}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="AudioStudio"
							options={{ title: "Audio Studio" }}
						>
							{() => (
								<AudioStudio
									organizationId={organizationId}
									projectId={projectId}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="DecisionStudio"
							options={{ title: "Decision Studio" }}
						>
							{() => (
								<DecisionStudio
									organizationId={organizationId}
									projectId={projectId}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Canvas">
							{() => <Canvas projectId={projectId} />}
						</Stack.Screen>
						<Stack.Screen
							name="Transcription"
							options={{ title: "Live transcription" }}
						>
							{() => (
								<Transcription
									projectId={voice.projectId}
									workspace={voiceName}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="VoiceCalls" options={{ title: "Voice calls" }}>
							{() => (
								<VoiceCalls
									organizationId={voice.organizationId}
									workspace={voiceName}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Skills">
							{({ navigation }) => (
								<Skills
									projectId={projectId}
									onUse={(skill) => navigation.push("Chat", { skill })}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="Connectors"
							options={{ title: "Connected apps" }}
							component={Connectors}
						/>
						<Stack.Screen name="Escape" options={{ title: "Sandbox Escape" }}>
							{({ navigation }) => (
								<Escape
									key={projectId}
									projectId={projectId}
									organizationId={organizationId}
									onHistory={() => navigation.navigate("EscapeRuns")}
									onLeaderboard={() => navigation.navigate("EscapeLeaderboard")}
									onReplay={(id) => navigation.navigate("EscapeReplay", { id })}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="EscapeRuns" options={{ title: "Saved runs" }}>
							{({ navigation }) => (
								<EscapeRuns
									organizationId={organizationId}
									onReplay={(id) => navigation.navigate("EscapeReplay", { id })}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="EscapeReplay" options={{ title: "Replay" }}>
							{({ route: current }) => (
								<EscapeReplay key={current.params.id} id={current.params.id} />
							)}
						</Stack.Screen>
						<Stack.Screen
							name="EscapeLeaderboard"
							options={{ title: "Rankings" }}
							component={EscapeLeaderboard}
						/>
						<Stack.Screen name="Settings">
							{({ navigation }) => (
								<Settings
									onSignedOut={onSignedOut}
									onNavigate={(next) => navigation.navigate(next)}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Points" options={{ title: "Your points" }}>
							{({ navigation }) => (
								<Points
									onLeaderboard={() => navigation.navigate("Leaderboard")}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen name="Leaderboard" component={Leaderboard} />
						<Stack.Screen
							name="Privacy"
							options={{ title: "Privacy and safety" }}
							component={Privacy}
						/>
						<Stack.Screen name="Workspaces">
							{({ navigation }) => (
								<Workspaces
									currentId={organizationId}
									onSelect={() => navigation.navigate("Home")}
								/>
							)}
						</Stack.Screen>
						<Stack.Screen
							name="DeleteAccount"
							options={{ title: "Delete account" }}
						>
							{() => <DeleteAccount onDeleted={onSignedOut} />}
						</Stack.Screen>
					</Stack.Navigator>
				</NavigationContainer>
			</Drawer>
		</VoiceCallsProvider>
	);
}

function Session() {
	const restored = useQuery({
		queryKey: ["native-session"],
		queryFn: restoreSession,
		retry: false,
		staleTime: Infinity,
	});
	const [token, setToken] = useState<string | null | undefined>(undefined);
	const signedOut = () => setToken(null);
	if (restored.isPending) {
		return (
			<Screen fullScreen>
				<Loading />
			</Screen>
		);
	}
	if (restored.isError) {
		return (
			<Screen fullScreen>
				<ErrorNotice
					error={restored.error}
					onRetry={() => void restored.refetch()}
				/>
			</Screen>
		);
	}
	return (token === undefined ? restored.data : token) ? (
		<AIConsentGate
			onDecline={() => void signOut().catch(clearSession).finally(signedOut)}
			onExpired={() => void clearSession().finally(signedOut)}
		>
			<WorkspaceGate onSignedOut={signedOut}>
				{(workspace) => (
					<Lounge workspace={workspace} onSignedOut={signedOut} />
				)}
			</WorkspaceGate>
		</AIConsentGate>
	) : (
		<SignIn onSignedIn={setToken} />
	);
}

export default function App() {
	return (
		<GestureHandlerRootView style={{ flex: 1 }}>
			<SafeAreaProvider>
				<QueryClientProvider client={queryClient}>
					<Session />
					<ToastHost />
				</QueryClientProvider>
			</SafeAreaProvider>
		</GestureHandlerRootView>
	);
}
