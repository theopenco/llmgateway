import dynamic from "next/dynamic";

import { BlogCta } from "@/components/blog/blog-cta";

import type { ChangelogTag } from "@/lib/changelog";

// Defer the prism-based highlighter chunk until a markdown document actually
// renders a fenced code block.
const SyntaxHighlightedPre = dynamic(() =>
	import("./markdown-code-block").then((mod) => mod.SyntaxHighlightedPre),
);

function MarkdownTable(props: React.ComponentPropsWithoutRef<"table">) {
	return (
		<div className="relative mb-4 w-full overflow-x-auto">
			<table {...props} className="w-full border-collapse text-sm" />
		</div>
	);
}

const API_ORIGIN = "https://api.llmgateway.io/";
const LINK_CLASS =
	"text-primary hover:text-primary/80 underline underline-offset-4 transition-colors";

const CODE_CLASS =
	"bg-muted text-foreground px-1.5 py-0.5 rounded text-sm font-mono border border-border break-words";

function MarkdownLink({
	children,
	...props
}: React.ComponentPropsWithoutRef<"a">) {
	// Markdown turns a bare endpoint in prose into a link. Endpoints answer a
	// browser or crawler with a 404, so show them as code.
	if (props.href?.startsWith(API_ORIGIN) && String(children) === props.href) {
		return <code className={CODE_CLASS}>{children}</code>;
	}
	return (
		<a {...props} className={LINK_CLASS}>
			{children}
		</a>
	);
}

export interface ChangelogFrontmatter {
	id: string;
	slug: string;
	date: string;
	title: string;
	summary: string;
	tags: ChangelogTag[];
	image: {
		src: string;
		alt: string;
		width: number;
		height: number;
	};
}

export interface ChangelogEntry extends ChangelogFrontmatter {
	content: string;
}

// Get markdown component options with custom styling
export function getMarkdownOptions() {
	return {
		overrides: {
			BlogCta: {
				component: BlogCta,
			},
			h1: {
				props: {
					className:
						"text-3xl md:text-4xl font-bold tracking-tight text-foreground mb-6 mt-8 scroll-mt-20",
				},
			},
			h2: {
				props: {
					className:
						"text-2xl md:text-3xl font-semibold text-foreground mt-10 mb-4 scroll-mt-20 border-b border-border pb-2",
				},
			},
			h3: {
				props: {
					className:
						"text-xl md:text-2xl font-medium text-foreground mt-8 mb-3 scroll-mt-20",
				},
			},
			h4: {
				props: {
					className: "text-lg font-medium text-foreground mt-6 mb-2",
				},
			},
			p: {
				props: {
					className: "text-muted-foreground leading-7 mb-4",
				},
			},
			ul: {
				props: {
					className: "list-disc list-outside space-y-2 mb-4",
				},
			},
			ol: {
				props: {
					className: "list-decimal list-outside space-y-2 mb-4",
				},
			},
			li: {
				props: {
					className: "text-muted-foreground leading-7",
				},
			},
			strong: {
				props: {
					className: "text-foreground font-semibold",
				},
			},
			code: {
				props: {
					className: CODE_CLASS,
				},
			},
			pre: {
				component: SyntaxHighlightedPre,
			},
			blockquote: {
				props: {
					className:
						"border-l-4 border-primary pl-4 py-2 italic text-muted-foreground mb-4 bg-muted/30 rounded-r",
				},
			},
			a: {
				component: MarkdownLink,
			},
			hr: {
				props: {
					className: "border-border my-8",
				},
			},
			table: {
				component: MarkdownTable,
			},
			thead: {
				props: {
					className: "border-b-2 border-border",
				},
			},
			tbody: {
				props: {
					className: "divide-y divide-border",
				},
			},
			tr: {
				props: {
					className: "border-b border-border",
				},
			},
			th: {
				props: {
					className: "text-left font-semibold text-foreground p-3 bg-muted/50",
				},
			},
			td: {
				props: {
					className: "text-muted-foreground p-3",
				},
			},
		},
	};
}
