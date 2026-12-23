import { pickText } from "@/lib/files";

export interface SkillDraft {
	name: string;
	description: string;
	instructions: string;
}

/** Reads a Markdown skill: a name and description above its instructions. */
export function parseSkill(content: string): SkillDraft {
	const [, head, body] =
		content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/) ?? [];
	const field = (key: string) =>
		head
			?.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]
			.trim()
			.replace(/^(["'])(.*)\1$/, "$2");
	const name = field("name");
	if (!name) {
		throw new Error(
			"This file has no skill in it. It must start with a name between two lines of dashes.",
		);
	}
	return {
		name: name.slice(0, 100),
		description: (field("description") ?? "").slice(0, 2000),
		instructions: body.trim(),
	};
}

export async function pickSkill() {
	const file = await pickText();
	if (!file) {
		return null;
	}
	if (!/\.(md|markdown)$/i.test(file.name)) {
		throw new Error("Choose a Markdown file that ends in .md.");
	}
	return parseSkill(file.content);
}
