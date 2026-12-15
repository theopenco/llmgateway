"use client";

import { Highlight, themes } from "prism-react-renderer";

import { cn } from "@/lib/utils";

import type { Language } from "prism-react-renderer";

export function ModelCodeExampleHighlight({
	code,
	language,
	dark,
}: {
	code: string;
	language: Language;
	dark: boolean;
}) {
	return (
		<Highlight
			code={code}
			language={language}
			theme={dark ? themes.dracula : themes.github}
		>
			{({ className, style, tokens, getLineProps, getTokenProps }) => (
				<pre
					className={cn(
						"max-h-80 overflow-auto p-4 text-xs leading-relaxed font-mono",
						className,
					)}
					style={style}
				>
					{tokens.map((line, i) => {
						const lineProps = getLineProps({ line });
						return (
							<div key={i} {...lineProps}>
								{line.map((token, key) => {
									const tokenProps = getTokenProps({ token });
									return <span key={key} {...tokenProps} />;
								})}
							</div>
						);
					})}
				</pre>
			)}
		</Highlight>
	);
}
