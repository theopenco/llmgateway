import { render, screen, userEvent } from "@testing-library/react-native";
import { useColorScheme } from "react-native";

import { Button, ErrorNotice, Field, Icon, IconButton } from "@/components/ui";
import { palettes } from "@/lib/colors";
import LoungeSymbol from "@/native/LoungeSymbolNativeComponent";

jest.mock("@/native/LoungeSymbolNativeComponent", () => ({
	__esModule: true,
	default: jest.fn(() => null),
}));

jest.useFakeTimers();
afterEach(() => jest.mocked(useColorScheme).mockReturnValue("light"));

/** The properties the native symbol was last drawn with. */
function symbol() {
	return (LoungeSymbol as unknown as jest.Mock).mock.calls.at(-1)?.[0];
}

test("symbols follow the app appearance", async () => {
	await render(<Icon name="mic" />);
	for (const scheme of ["light", "dark"] as const) {
		jest.mocked(useColorScheme).mockReturnValue(scheme);
		await screen.rerender(<Icon name="mic" />);
		expect(symbol()).toMatchObject({
			name: "mic",
			tint: palettes[scheme].text,
		});
	}
});

test("filled icon buttons resolve their contrasting dark-theme color", async () => {
	jest.mocked(useColorScheme).mockReturnValue("dark");
	await render(
		<IconButton
			name="stop"
			variant="filled"
			accessibilityLabel="Stop recording"
			onPress={jest.fn()}
		/>,
	);
	expect(symbol()).toMatchObject({
		name: "stop.fill",
		tint: palettes.dark.ink,
	});
});

test("prevents repeat submissions while a request is pending", async () => {
	const press = jest.fn();
	const user = userEvent.setup();
	await render(<Button title="Save skill" onPress={press} busy />);
	expect(screen.getByRole("button", { name: "Save skill" })).toBeDisabled();
	await user.press(screen.getByRole("button", { name: "Save skill" }));
	expect(press).not.toHaveBeenCalled();
	await screen.rerender(<Button title="Save skill" onPress={press} />);
	await user.press(screen.getByRole("button", { name: "Save skill" }));
	expect(press).toHaveBeenCalledTimes(1);
});

test("labels fields for assistive technology and accepts typing", async () => {
	const changed = jest.fn();
	await render(<Field label="Project name" onChangeText={changed} />);
	await userEvent
		.setup()
		.type(screen.getByLabelText("Project name"), "Writing");
	expect(changed).toHaveBeenLastCalledWith("Writing");
});

test("announces actionable errors", async () => {
	await render(
		<ErrorNotice error={new Error("Check your connection and try again.")} />,
	);
	expect(screen.getByRole("alert")).toHaveTextContent(
		"Check your connection and try again.",
	);
});
