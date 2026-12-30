import { types } from "@react-native-documents/picker";

import { pickFile } from "@/lib/files";

import {
	knowledgeFileRefusal,
	MAX_KNOWLEDGE_PDF_BYTES,
} from "@llmgateway/shared/knowledge-file";

const supportedExtension =
	/\.(txt|md|markdown|mdx|csv|tsv|json|yaml|yml|xml|html|log|js|jsx|ts|tsx|py|rb|go|rs|java|c|cpp|h|css|pdf)$/i;

export async function pickKnowledgeFile() {
	const file = await pickFile([types.allFiles], MAX_KNOWLEDGE_PDF_BYTES);
	if (!file) {
		return file;
	}
	const refusal = knowledgeFileRefusal(file.name, file.mimeType);
	if (refusal) {
		throw new Error(refusal);
	}
	if (!supportedExtension.test(file.name)) {
		throw new Error("Choose a PDF, CSV, text, or source-code file.");
	}
	return file;
}
