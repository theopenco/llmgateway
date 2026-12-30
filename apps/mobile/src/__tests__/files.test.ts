import { pick } from "@react-native-documents/picker";
import { FileSystem } from "react-native-file-access";

import { pickFile } from "@/lib/files";
import { pickKnowledgeFile } from "@/lib/knowledge-files";

jest.mock("@react-native-documents/picker", () => ({
	errorCodes: {},
	isErrorWithCode: () => false,
	pick: jest.fn(),
	types: { allFiles: "public.item" },
}));
jest.mock("react-native-file-access", () => ({
	FileSystem: { stat: jest.fn(), readFile: jest.fn(), unlink: jest.fn() },
}));

function choose(name: string, type: string, size: number) {
	jest
		.mocked(pick)
		.mockResolvedValueOnce([
			{ name, type, uri: `file:///tmp/${name}`, hasRequestedType: true },
		] as never);
	jest.mocked(FileSystem.stat).mockResolvedValueOnce({ size } as never);
	jest.mocked(FileSystem.readFile).mockResolvedValueOnce("dGV4dA==");
}

test("a project takes PDFs up to 5 MB", async () => {
	choose("guide.pdf", "application/pdf", 5_000_000);
	await expect(pickKnowledgeFile()).resolves.toMatchObject({
		name: "guide.pdf",
	});

	choose("guide.pdf", "application/pdf", 5_000_001);
	await expect(pickKnowledgeFile()).rejects.toThrow(
		"Choose a PDF smaller than 5 MB.",
	);
});

test("other project files and chat attachments keep the 10 MB limit", async () => {
	choose("table.csv", "text/csv", 6_000_000);
	await expect(pickKnowledgeFile()).resolves.toMatchObject({
		name: "table.csv",
	});

	choose("guide.pdf", "application/pdf", 6_000_000);
	await expect(pickFile()).resolves.toMatchObject({ name: "guide.pdf" });

	choose("table.csv", "text/csv", 10_000_001);
	await expect(pickKnowledgeFile()).rejects.toThrow(
		"Choose a file smaller than 10 MB.",
	);
});
