import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react-native";

import { ImageViewer } from "@/components/ImageViewer";

jest.mock("@/lib/export-image", () => ({
	exportImage: jest.fn(),
	inlineImage: () => ({ mediaType: "image/png", base64: "" }),
	isSvg: () => false,
}));
jest.mock("@/components/GeneratedImageView", () => ({
	GeneratedImageView: () => null,
}));
jest.mock("@/components/ReportSheet", () => ({ ReportSheet: () => null }));
jest.mock("@/components/Toast", () => ({
	toast: jest.fn(),
	ToastHost: () => null,
}));

const images = ["one", "two", "three"].map((label) => ({
	url: "data:image/png;base64,iVBORw0KGgo=",
	label,
}));
const viewer = (index?: number) => (
	<QueryClientProvider client={new QueryClient()}>
		<ImageViewer images={images} index={index} onClose={jest.fn()} />
	</QueryClientProvider>
);

test("opens on the chosen picture after an earlier one was swiped to", async () => {
	const view = await render(viewer(0));
	expect(screen.getByText("1 of 3")).toBeOnTheScreen();
	await fireEvent(screen.getByTestId("picture-pager"), "momentumScrollEnd", {
		nativeEvent: { contentOffset: { x: 750 * 2 } },
	});
	expect(screen.getByText("3 of 3")).toBeOnTheScreen();
	// "Edit this picture" closes the viewer from outside.
	await view.rerender(viewer(undefined));
	await view.rerender(viewer(1));
	expect(screen.getByText("2 of 3")).toBeOnTheScreen();
});
