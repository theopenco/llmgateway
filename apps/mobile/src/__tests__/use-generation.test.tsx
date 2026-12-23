import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react-native";

import { useGeneration } from "@/hooks/use-generation";

import type { PropsWithChildren } from "react";

jest.mock("@/api/client", () => ({
	queryClient: { invalidateQueries: jest.fn() },
}));

async function studio(store: (value: string, id: string) => Promise<unknown>) {
	const client = new QueryClient();
	const { result } = await renderHook(
		() => useGeneration<string>("/history", store),
		{
			wrapper: ({ children }: PropsWithChildren) => (
				<QueryClientProvider client={client}>{children}</QueryClientProvider>
			),
		},
	);
	return result;
}

test("a result keeps one name from its first picture to history", async () => {
	const store = jest.fn(async () => undefined);
	const result = await studio(store);
	let id = "";
	await act(async () => {
		id = result.current.show("sketch");
	});
	expect(result.current).toMatchObject({ current: "sketch", id });
	await act(async () => result.current.update(id, "half"));
	expect(result.current).toMatchObject({ current: "half", id });
	await act(async () => result.current.finish(id, "whole"));
	expect(result.current).toMatchObject({ current: "whole", id });
	expect(store).toHaveBeenCalledWith("whole", id);
	await act(async () => {
		expect(result.current.show("next")).not.toBe(id);
	});
});

test("a result that was hidden stays away, and still gets into history", async () => {
	const store = jest.fn(async () => undefined);
	const result = await studio(store);
	let id = "";
	await act(async () => {
		id = result.current.show("first picture");
	});
	await act(async () => result.current.clear());
	await act(async () => result.current.update(id, "second picture"));
	expect(result.current.current).toBeUndefined();
	await act(async () => result.current.finish(id, "both"));
	expect(result.current.current).toBeUndefined();
	expect(store).toHaveBeenCalledWith("both", id);
});

test("a result is not lost when its save fails after the studio was cleared", async () => {
	let fail = (_cause: Error) => {};
	const store = jest
		.fn<Promise<unknown>, [string, string]>()
		.mockImplementationOnce(
			() =>
				new Promise((_resolve, reject) => {
					fail = reject;
				}),
		)
		.mockResolvedValue(undefined);
	const result = await studio(store);
	let id = "";
	await act(async () => {
		id = result.current.show("recording");
	});
	await act(async () => result.current.finish(id, "recording"));
	expect(result.current.saving).toBe(true);
	await act(async () => result.current.clear());
	await act(async () => fail(new Error("Offline")));
	await waitFor(() =>
		expect(result.current.error).toEqual(new Error("Offline")),
	);
	expect(result.current.unsaved).toBe(true);
	await act(async () => result.current.retry());
	await waitFor(() => expect(result.current.unsaved).toBe(false));
	expect(store).toHaveBeenLastCalledWith("recording", id);
	await act(async () => result.current.clear());
	expect(result.current.error).toBeNull();
});
