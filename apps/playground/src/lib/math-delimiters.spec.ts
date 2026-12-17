import { describe, expect, test } from "vitest";

import { normalizeMathDelimiters } from "./math-delimiters";

describe("normalizeMathDelimiters", () => {
	test.each([
		["$H_2O_2$, $P_2O_5$", "$$H_2O_2$$, $$P_2O_5$$"],
		[
			String.raw`à $30\text{ m} \times 1,4\text{ m}$ mit`,
			String.raw`à $$30\text{ m} \times 1,4\text{ m}$$ mit`,
		],
		[
			String.raw`Reihe $\rightarrow$ 150 ($2,5\text{ m}^2$ Brutto)`,
			String.raw`Reihe $$\rightarrow$$ 150 ($$2,5\text{ m}^2$$ Brutto)`,
		],
		["the $n$th term on the $x$-axis", "the $$n$$th term on the $$x$$-axis"],
		["设$x$为实数", "设$$x$$为实数"],
		[String.raw`$5\$$`, String.raw`$$ 5\$ $$`],
		[String.raw`where \(a^2 + b^2\) holds`, "where $$a^2 + b^2$$ holds"],
		[String.raw`then \[x+1\] inline`, "then $$x+1$$ inline"],
	])("converts inline math %j", (input, expected) => {
		expect(normalizeMathDelimiters(input)).toBe(expected);
	});

	test.each([
		[String.raw`\[ E = mc^2 \]`, "$$\nE = mc^2\n$$"],
		[String.raw`\[` + "\nE = mc^2\n" + String.raw`\]`, "$$\nE = mc^2\n$$"],
		[
			"> Quote:\n> " + String.raw`\[ E = mc^2 \]`,
			"> Quote:\n> $$\n> E = mc^2\n> $$",
		],
		[
			"1. Step:\n   " + String.raw`\[ x = 1 \]` + "\n2. Next",
			"1. Step:\n   $$\n   x = 1\n   $$\n2. Next",
		],
	])("converts display math %j into a math block", (input, expected) => {
		expect(normalizeMathDelimiters(input)).toBe(expected);
	});

	test.each([
		"It costs $5 and $10 per month.",
		"From $5-$10, or $20/month vs $30/month.",
		"Priced at 30$/month vs 40$/month.",
		"| Item | Price |\n| --- | --- |\n| Seeds | $5 |\n| Soil | $10 |",
		"| $a | b$ |",
		"Set $HOME and $PATH first.",
		"$ x$ and $x $",
		"$a +\nb$",
		String.raw`Escaped \$5 and \$x\$`,
		String.raw`\$$x$`,
		"Run `echo $HOME$` first.",
		"```bash\necho $a$\n```",
		"~~~\n" + String.raw`\(x\)` + "\n~~~",
		"```tex\n$x$",
		"Inline $$a+b$$ and\n\n$$\nE = mc^2\n$$",
		"Streaming $x^2",
		String.raw`Streaming \(x`,
		String.raw`Streaming \[ x`,
		"Streaming `code $x$",
	])("leaves %j unchanged", (input) => {
		expect(normalizeMathDelimiters(input)).toBe(input);
	});
});
