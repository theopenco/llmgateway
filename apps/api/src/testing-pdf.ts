// Trailer entries that lock the document behind a password nobody knows.
export const LOCKED_PDF_TRAILER = `/ID [<00> <00>] /Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${"00".repeat(32)}> /U <${"11".repeat(32)}> >>`;

// Builds a small PDF from the text lines of each page.
export function buildPdf(pages: string[][], trailer = ""): Buffer {
	const contentsStart = 4 + pages.length;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i} 0 R`).join(" ")}] /Count ${pages.length} >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		...pages.map(
			(_, i) =>
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 14400 14400] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentsStart + i} 0 R >>`,
		),
		...pages.map((lines) => {
			const text = lines
				.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`)
				.join("\n");
			const stream = `BT /F1 12 Tf 14 TL 72 14000 Td\n${text}\nET`;
			return `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
		}),
	];

	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, i) => {
		const offset = pdf.length;
		pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const entries = offsets.map(
		(offset) => `${String(offset).padStart(10, "0")} 00000 n \n`,
	);
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${pdf.length}\n%%EOF`;
	return Buffer.from(pdf, "latin1");
}
