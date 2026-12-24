import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Linking, Text, View } from "react-native";

import { startBrowserSignIn } from "@/auth/browser-sign-in";
import { auth, signIn, signUp } from "@/auth/session";
import { Lobby } from "@/components/Lobby";
import { toast } from "@/components/Toast";
import {
	Button,
	ErrorNotice,
	Field,
	IconButton,
	Screen,
	Segmented,
	styles,
} from "@/components/ui";
import { config } from "@/config";
import { BrowserSignIn } from "@/screens/BrowserSignIn";

import type { ComponentRef } from "react";
import type { TextInput } from "react-native";

type Mode = "signin" | "signup" | "reset";

const greetings: Record<Mode, { headline: string; message: string }> = {
	signin: {
		headline: "Welcome back to the Lounge.",
		message:
			"Your chats, studios, and favorite models are right where you left them.",
	},
	signup: {
		headline: "Pull up a chair.",
		message: "Chat, draw, film, and talk with the best AI models in one place.",
	},
	reset: {
		headline: "Let’s get you back in.",
		message: "We will email you a link to set a new password.",
	},
};

export function SignIn({
	onSignedIn,
}: {
	onSignedIn: (token: string) => void;
}) {
	const [mode, setMode] = useState<Mode>("signin");
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [visible, setVisible] = useState(false);
	const [notice, setNotice] = useState("");
	const emailRef = useRef<ComponentRef<typeof TextInput>>(null);
	const passwordRef = useRef<ComponentRef<typeof TextInput>>(null);
	const browserControllerRef = useRef<AbortController | null>(null);
	useEffect(
		() => () =>
			browserControllerRef.current?.abort(new Error("Sign-in cancelled.")),
		[],
	);
	const browser = useMutation({ mutationFn: startBrowserSignIn });
	function startBrowser() {
		browserControllerRef.current?.abort(new Error("Sign-in cancelled."));
		const controller = new AbortController();
		browserControllerRef.current = controller;
		browser.reset();
		browser.mutate(controller.signal);
	}
	const login = useMutation({
		mutationFn: () => signIn(email, password),
		onSuccess: (token) => onSignedIn(token),
	});
	const signup = useMutation({
		mutationFn: () => signUp({ name, email, password }),
		onSuccess: (token) => {
			if (token) {
				toast("Welcome. Check your email to confirm your address.", "mail");
				onSignedIn(token);
				return;
			}
			setMode("signin");
			setNotice("Check your email to verify your account, then sign in.");
		},
	});
	const reset = useMutation({
		mutationFn: async () => {
			const result = await auth.requestPasswordReset({
				email: email.trim(),
				redirectTo: `${config.accountUrl}/reset-password`,
			});
			if (result.error) {
				throw new Error(
					result.error.message ?? "Could not request a password reset.",
				);
			}
		},
		onSuccess: () =>
			setNotice(
				"If an account exists for this email, you will receive a password reset link.",
			),
	});
	const openPage = useMutation({
		mutationFn: (page: "terms" | "privacy") =>
			Linking.openURL(`${config.accountUrl}/legal/${page}`),
	});
	const accountBusy = login.isPending || signup.isPending || reset.isPending;
	const busy = accountBusy || browser.isPending;
	function changeMode(next: Mode) {
		setMode(next);
		setNotice("");
		login.reset();
		signup.reset();
		reset.reset();
		browser.reset();
	}
	if (browser.data && browserControllerRef.current) {
		return (
			<BrowserSignIn
				request={browser.data}
				signal={browserControllerRef.current.signal}
				onSignedIn={onSignedIn}
				onRestart={startBrowser}
				onCancel={() => {
					browserControllerRef.current?.abort(new Error("Sign-in cancelled."));
					browser.reset();
				}}
			/>
		);
	}
	const tooShort = mode === "signup" && password.length < 12;
	return (
		<Screen fullScreen width={480} contentStyle={{ paddingTop: 10, gap: 18 }}>
			<Lobby {...greetings[mode]} />
			{mode !== "reset" && (
				<Segmented
					label="Account"
					value={mode}
					disabled={busy}
					options={[
						{ value: "signin", label: "Sign in" },
						{
							value: "signup",
							label: "Create account",
							accessibilityLabel: "Create an account",
						},
					]}
					onChange={changeMode}
				/>
			)}
			{mode === "signup" && (
				<Field
					label="Name"
					value={name}
					onChangeText={setName}
					autoComplete="name"
					textContentType="name"
					returnKeyType="next"
					submitBehavior="submit"
					onSubmitEditing={() => emailRef.current?.focus()}
				/>
			)}
			<Field
				label="Email"
				autoCapitalize="none"
				autoCorrect={false}
				autoComplete="email"
				textContentType="username"
				keyboardType="email-address"
				value={email}
				onChangeText={setEmail}
				inputRef={emailRef}
				{...(mode !== "reset" && {
					returnKeyType: "next",
					submitBehavior: "submit",
					onSubmitEditing: () => passwordRef.current?.focus(),
				})}
			/>
			{mode !== "reset" && (
				<Field
					label="Password"
					secureTextEntry={!visible}
					autoCapitalize="none"
					autoCorrect={false}
					autoComplete={mode === "signin" ? "current-password" : "new-password"}
					// iOS cannot save a suggested password for an app without an
					// associated domain, and its suggestion covers the field.
					textContentType="password"
					value={password}
					onChangeText={setPassword}
					inputRef={passwordRef}
					accessory={
						<IconButton
							name={visible ? "hidden" : "visible"}
							accessibilityLabel={visible ? "Hide password" : "Show password"}
							iconSize={19}
							color="muted"
							onPress={() => setVisible(!visible)}
						/>
					}
					hint={mode === "signup" ? "At least 12 characters." : undefined}
					onSubmitEditing={() => {
						if (mode === "signin" && email.trim() && password && !busy) {
							login.mutate();
						}
					}}
				/>
			)}
			<ErrorNotice
				error={
					login.error ??
					signup.error ??
					reset.error ??
					browser.error ??
					openPage.error
				}
			/>
			{!!notice && (
				<Text role="alert" style={styles.body}>
					{notice}
				</Text>
			)}
			<Button
				accessibilityLabel={mode === "signin" ? "Enter the Lounge" : undefined}
				title={
					mode === "signin"
						? "Enter the Lounge"
						: mode === "signup"
							? "Create account"
							: "Send reset link"
				}
				busy={accountBusy}
				disabled={
					busy ||
					!email.trim() ||
					(mode !== "reset" && !password) ||
					(mode === "signup" &&
						(!name.trim() || tooShort || password.length > 128))
				}
				onPress={() =>
					mode === "signin"
						? login.mutate()
						: mode === "signup"
							? signup.mutate()
							: reset.mutate()
				}
			/>
			{mode === "signin" && (
				<View style={{ gap: 10 }}>
					<Button
						title="Forgot password?"
						quiet
						compact
						disabled={busy}
						onPress={() => changeMode("reset")}
					/>
					<Button
						title="Continue with single sign-on"
						icon="building"
						secondary
						busy={browser.isPending}
						disabled={busy}
						onPress={startBrowser}
					/>
					<Text style={[styles.caption, { textAlign: "center" }]}>
						Joined on the web with Google, GitHub, or a passkey? Use “Forgot
						password?” to set a password for the app.
					</Text>
				</View>
			)}
			{mode === "reset" && (
				<Button
					title="Back to sign in"
					quiet
					disabled={busy}
					onPress={() => changeMode("signin")}
				/>
			)}
			{mode === "signup" && (
				<Text style={[styles.caption, { textAlign: "center" }]}>
					By creating an account you confirm you are 18 or older and agree to
					the Terms of Use and Privacy Policy. Objectionable content and abusive
					behavior are not tolerated.
				</Text>
			)}
			<View
				style={{
					flexDirection: "row",
					justifyContent: "center",
					marginTop: "auto",
				}}
			>
				<Button
					title="Terms of Use"
					quiet
					compact
					onPress={() => openPage.mutate("terms")}
				/>
				<Button
					title="Privacy Policy"
					quiet
					compact
					onPress={() => openPage.mutate("privacy")}
				/>
			</View>
		</Screen>
	);
}
