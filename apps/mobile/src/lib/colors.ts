import { DynamicColorIOS, useColorScheme } from "react-native";

// Paper and ink by day, ink and lamplight by night. Gold marks what is
// selected or earned; everything else stays neutral.
export const palettes = {
	light: {
		background: "#FBFAF7",
		panel: "#FFFFFF",
		surface: "#F3F0E9",
		subtle: "#E6E1D6",
		border: "#8C8678",
		text: "#17140F",
		muted: "#6A6457",
		placeholder: "#726C5F",
		accent: "#17140F",
		ink: "#FBFAF7",
		gold: "#86601B",
		goldFill: "#D4B06A",
		goldSoft: "#F5ECD7",
		onGold: "#221A0A",
		success: "#2E6B3F",
		error: "#B3261E",
	},
	dark: {
		background: "#0B0A09",
		panel: "#161513",
		surface: "#201E1B",
		subtle: "#2E2B27",
		border: "#7D776C",
		text: "#F6F2EA",
		muted: "#ABA499",
		placeholder: "#978F83",
		accent: "#F6F2EA",
		ink: "#17140F",
		gold: "#E0BD7A",
		goldFill: "#D4B06A",
		goldSoft: "#2A2317",
		onGold: "#1D1607",
		success: "#8FD19E",
		error: "#FF9A8F",
	},
};

export type Palette = typeof palettes.light;
export type ColorName = keyof Palette;

function adaptive(key: ColorName) {
	return DynamicColorIOS({
		light: palettes.light[key],
		dark: palettes.dark[key],
	});
}

export const colors = {
	background: adaptive("background"),
	panel: adaptive("panel"),
	surface: adaptive("surface"),
	subtle: adaptive("subtle"),
	border: adaptive("border"),
	text: adaptive("text"),
	muted: adaptive("muted"),
	placeholder: adaptive("placeholder"),
	accent: adaptive("accent"),
	ink: adaptive("ink"),
	gold: adaptive("gold"),
	goldFill: adaptive("goldFill"),
	goldSoft: adaptive("goldSoft"),
	onGold: adaptive("onGold"),
	success: adaptive("success"),
	error: adaptive("error"),
};

export function usePalette() {
	return palettes[useColorScheme() === "dark" ? "dark" : "light"];
}
