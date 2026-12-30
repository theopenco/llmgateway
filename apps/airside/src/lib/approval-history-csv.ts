export function csvCell(value: string | null): string {
	const text = value ?? "";
	const unsafe = text.charCodeAt(0) <= 31 || hasFormulaPrefix(text);
	const safe = unsafe ? `'${text}` : text;
	return `"${safe.replaceAll('"', '""')}"`;
}

export function csvRow(values: (string | null)[]): string {
	return values.map(csvCell).join(",") + "\r\n";
}

function hasFormulaPrefix(text: string): boolean {
	for (const character of text) {
		if (
			character.charCodeAt(0) > 31 &&
			character !== "\u200b" &&
			character.trim()
		) {
			return "=+@-".includes(character);
		}
	}
	return false;
}

export function approvalHistoryCsv(rows: string[]) {
	return new Blob(["\uFEFF", ...rows], { type: "text/csv;charset=utf-8" });
}
