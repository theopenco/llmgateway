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
		files: ["**/*.{ts,tsx}"],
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
	{
		rules: {
			"@eslint-react/hooks-extra/no-direct-set-state-in-use-effect": "off",
			"@eslint-react/no-array-index-key": "off",
			"@eslint-react/no-children-to-array": "off",
			"@eslint-react/no-unstable-context-value": "off",
			"@eslint-react/naming-convention/ref-name": "off",
			"@eslint-react/naming-convention/use-state": "off",
		},
	},
	{
		// Mocks keep the names of the hooks they stand in for.
		files: ["src/__tests__/**"],
		rules: { "@eslint-react/no-unnecessary-use-prefix": "off" },
	},
];
