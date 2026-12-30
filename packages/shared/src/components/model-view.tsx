"use client";

import { createContext, use, useMemo, useState } from "react";

import { MODEL_VIEW_COOKIE_NAME } from "@/model-view.js";

import type { ModelView } from "@/model-view.js";
import type { ReactNode } from "react";

const ModelViewContext = createContext<{
	view: ModelView;
	setView: (view: ModelView) => void;
}>({ view: "canonical", setView: () => undefined });

/** Pass the cookie value the server read, so the first paint is already right. */
export function ModelViewProvider({
	initialView,
	persist = true,
	children,
}: {
	initialView: ModelView;
	/** Off for demos, whose choice must not become the visitor's preference. */
	persist?: boolean;
	children: ReactNode;
}) {
	const [view, setValue] = useState(initialView);
	const value = useMemo(
		() => ({
			view,
			setView: (next: ModelView) => {
				setValue(next);
				if (!persist) {
					return;
				}
				document.cookie = `${MODEL_VIEW_COOKIE_NAME}=${next}; path=/; max-age=31536000; samesite=lax`;
			},
		}),
		[view, persist],
	);
	return <ModelViewContext value={value}>{children}</ModelViewContext>;
}

export function useModelView() {
	return use(ModelViewContext);
}

const OPTIONS: { value: ModelView; label: string; title: string }[] = [
	{
		value: "canonical",
		label: "Models",
		title: "One row per model, across every provider and region that served it",
	},
	{
		value: "mapping",
		label: "Mappings",
		title: "One row per provider, model and region",
	},
];

/** Page-level switch between canonical models and provider mappings. */
export function ModelViewSelector() {
	const { view, setView } = useModelView();
	return (
		<div
			role="group"
			aria-label="Group model usage by"
			className="inline-flex w-fit items-center rounded-lg border border-border/60 bg-muted/40 p-0.5"
		>
			{OPTIONS.map((option) => (
				<button
					key={option.value}
					type="button"
					title={option.title}
					aria-pressed={view === option.value}
					onClick={() => setView(option.value)}
					className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
						view === option.value
							? "bg-background text-foreground shadow-sm"
							: "text-muted-foreground hover:text-foreground"
					}`}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}
