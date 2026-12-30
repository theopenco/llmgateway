import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	userEvent,
	waitFor,
} from "@testing-library/react-native";
import { Settings } from "react-native";

import { client } from "@/api/client";
import { ReportSheet } from "@/components/ReportSheet";
import { parseJson } from "@/lib/local-setting";

import type { ReportSubject } from "@/api/reports";

jest.mock("@/api/client", () => ({
	api: {
		useQuery: () => ({ data: { user: { email: "member@example.test" } } }),
	},
	client: { POST: jest.fn() },
}));
jest.useFakeTimers();

const reply: ReportSubject = {
	kind: "reply",
	name: "A model",
	reference: "reply:one",
	excerpt: "The words of the reply",
};
const post = client.POST as jest.Mock<
	Promise<unknown>,
	[string, { body: { category: string; description: string } }]
>;
const onClose = jest.fn();
const onHidden = jest.fn();

beforeEach(() => {
	jest.clearAllMocks();
	Settings.set({ loungeSafety: null });
	post.mockResolvedValue({ data: { success: true, reference: "R-1" } });
});

async function show(subject: ReportSubject) {
	await render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { mutations: { retry: false } } })
			}
		>
			<ReportSheet subject={subject} onClose={onClose} onHidden={onHidden} />
		</QueryClientProvider>,
	);
	return userEvent.setup();
}
const hidden = () => parseJson(Settings.get("loungeSafety"));

test("needs a reason, sends the content along, and hides it", async () => {
	const user = await show(reply);
	expect(screen.getByRole("button", { name: "Send report" })).toBeDisabled();
	await user.press(screen.getByRole("radio", { name: "Child safety" }));
	await user.press(screen.getByRole("button", { name: "Send report" }));
	await waitFor(() => expect(onHidden).toHaveBeenCalledTimes(1));
	const [path, { body }] = post.mock.calls[0];
	expect(path).toBe("/public/abuse-reports");
	expect(body).toMatchObject({
		category: "child_safety",
		reporterEmail: "member@example.test",
	});
	expect(body.description).toContain("reply:one");
	expect(body.description).toContain("The words of the reply");
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(hidden()).toEqual({ people: [], items: ["reply:one"] });
});

test("leaves the content out when asked, and keeps it visible", async () => {
	const user = await show(reply);
	await user.press(screen.getByRole("radio", { name: "Hate or harassment" }));
	for (const name of ["Include the content", "Hide it for me"]) {
		await fireEvent(screen.getByRole("switch", { name }), "valueChange", false);
	}
	await user.press(screen.getByRole("button", { name: "Send report" }));
	await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
	expect(post.mock.calls[0][1].body.description).not.toContain(
		"The words of the reply",
	);
	expect(onHidden).not.toHaveBeenCalled();
	expect(hidden()).toBeUndefined();
});

test("reporting a person blocks them", async () => {
	const user = await show({
		kind: "person",
		name: "@someone",
		reference: "user:someone",
		username: "someone",
	});
	await user.press(
		screen.getByRole("radio", { name: "Scam or impersonation" }),
	);
	await user.press(screen.getByRole("button", { name: "Send report" }));
	await waitFor(() =>
		expect(hidden()).toEqual({ people: ["someone"], items: [] }),
	);
});

test("a failed report stays open and hides nothing", async () => {
	post.mockRejectedValue(new Error("Offline"));
	const user = await show(reply);
	await user.press(screen.getByRole("radio", { name: "Something else" }));
	await user.press(screen.getByRole("button", { name: "Send report" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
	expect(
		screen.getByRole("button", { name: "Email the team instead" }),
	).toBeOnTheScreen();
	expect(onClose).not.toHaveBeenCalled();
	expect(hidden()).toBeUndefined();
});
