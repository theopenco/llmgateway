import lint from "../../eslint.config.mjs";
import { react } from "@abinnovision/eslint-config-react";
import typescriptParser from "@typescript-eslint/parser";

export default [
	{
		ignores: [
			"ios/**",
			"src/generated/**",
			"build/**",
			"artifacts/**",
			"coverage/**",
			"**/v1.d.ts",
			"**/gateway.d.ts",
		],
	},
	...lint,
	...react,
	{
		// Metro bundles pictures and fonts through require.
		rules: {
			"@typescript-eslint/no-require-imports": [
				"error",
				{ allow: ["\\.(png|jpg)$"] },
			],
		},
	},
	{
		files: ["e2e/**/*.{ts,mts}", "scripts/**/*.tsx"],
		languageOptions: {
			parser: typescriptParser,
			parserOptions: { project: "./e2e/tsconfig.json" },
		},
	},
	{ rules: { "@eslint-react/no-unstable-context-value": "off" } },
];
