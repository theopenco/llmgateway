import { gatewayFetch } from "@/api/gateway-fetch";
import { ensureGatewayKey } from "@/api/gateway-key";

jest.mock("@/api/gateway-key", () => ({ ensureGatewayKey: jest.fn() }));

test("repeats a request once when its key was renewed on the way", async () => {
	jest.mocked(ensureGatewayKey).mockResolvedValue("fixture-renewed");
	const sent: string[][] = [];
	const send = jest.fn(async (request: Request) => {
		sent.push([
			request.headers.get("Authorization") ?? "",
			await request.text(),
		]);
		return new Response("{}", { status: sent.length === 1 ? 401 : 200 });
	});
	const chat = () =>
		new Request("https://example.test/chat", {
			method: "POST",
			headers: { Authorization: "Bearer fixture-original" },
			body: "{}",
		});
	expect((await gatewayFetch("project", send)(chat())).status).toBe(200);
	expect(sent).toEqual([
		["Bearer fixture-original", "{}"],
		["Bearer fixture-renewed", "{}"],
	]);
	const refuse = jest.fn(async () => new Response("{}", { status: 401 }));
	expect((await gatewayFetch("project", refuse)(chat())).status).toBe(401);
	expect(refuse).toHaveBeenCalledTimes(2);
});
