import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { useState } from "react";
import { Text } from "react-native";
import { State } from "react-native-gesture-handler";
import {
	fireGestureHandler,
	getByGestureTestId,
} from "react-native-gesture-handler/jest-utils";

import { Drawer } from "@/components/Drawer";

import type { PanGesture } from "react-native-gesture-handler";

// The library's mock makes a new value on every render, which would run the
// drawer's effect each time.
jest.mock("react-native-reanimated", () => {
	const { useState: useOnce } = jest.requireActual<{
		useState: <T>(initial: () => T) => [T];
	}>("react");
	return {
		...jest.requireActual("react-native-reanimated/mock"),
		useSharedValue: (value: number) => useOnce(() => ({ value }))[0],
	};
});

const onOpenChange = jest.fn();
function Home() {
	const [open, setOpen] = useState(false);
	return (
		<Drawer
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				setOpen(next);
			}}
			swipeToOpen
			sidebar={<Text>Your chats</Text>}
		>
			<Text>Ask anything</Text>
		</Drawer>
	);
}
const panel = () =>
	screen.queryByText("Your chats", { includeHiddenElements: true });
const touch = async (
	events: Parameters<typeof fireGestureHandler<PanGesture>>[1],
) => {
	await act(async () => {
		fireGestureHandler<PanGesture>(getByGestureTestId("drawer-edge"), events);
	});
};

beforeEach(async () => {
	onOpenChange.mockClear();
	await render(<Home />);
	expect(panel()).toBeNull();
});

test("a touch on the edge that never becomes a swipe leaves nothing over the chat", async () => {
	// fireGestureHandler ends every gesture as a success, so this one is told by hand.
	const { handlers } = getByGestureTestId("drawer-edge") as PanGesture;
	const event = {} as Parameters<NonNullable<typeof handlers.onBegin>>[0];
	await act(async () => handlers.onBegin?.(event));
	expect(screen.getByTestId("drawer-overlay")).toHaveProp(
		"pointerEvents",
		"none",
	);
	await act(async () => handlers.onFinalize?.(event, false));
	expect(onOpenChange).not.toHaveBeenCalled();
	expect(panel()).toBeNull();
});

test("a swipe that is let go of early leaves nothing over the chat", async () => {
	await touch([
		{ state: State.BEGAN },
		{ state: State.ACTIVE, translationX: 20 },
		{ state: State.END, translationX: 40, velocityX: 0 },
	]);
	expect(onOpenChange).toHaveBeenLastCalledWith(false);
	expect(panel()).toBeNull();
});

test("a swipe opens it, and closing takes it away", async () => {
	await touch([
		{ state: State.BEGAN },
		{ state: State.ACTIVE, translationX: 20 },
		{ state: State.END, translationX: 300, velocityX: 900 },
	]);
	expect(onOpenChange).toHaveBeenLastCalledWith(true);
	expect(panel()).toBeOnTheScreen();
	expect(screen.getByTestId("drawer-overlay")).toHaveProp(
		"pointerEvents",
		"auto",
	);
	await fireEvent.press(screen.getByTestId("drawer-scrim"));
	expect(panel()).toBeNull();
});
