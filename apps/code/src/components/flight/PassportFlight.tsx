"use client";

import { BookOpen, BookX, Plane } from "lucide-react";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";

import {
	AnthropicIcon,
	ClineIcon,
	DeepseekIcon,
	GeminiIcon,
	OpenAIIcon,
	OpenCodeIcon,
} from "@llmgateway/shared/components";

import styles from "./flight.module.css";

import type { createPassport } from "./passport-scene";

const agents = [
	{ name: "Claude Code", icon: AnthropicIcon },
	{ name: "OpenCode", icon: OpenCodeIcon },
	{ name: "Cline", icon: ClineIcon },
];
const models = [
	{ name: "GPT", icon: OpenAIIcon },
	{ name: "Gemini", icon: GeminiIcon },
	{ name: "DeepSeek", icon: DeepseekIcon },
];

export function PassportFlight() {
	const canvas = useRef<HTMLCanvasElement>(null);
	const artwork = useRef<HTMLImageElement>(null);
	const passport = useRef<ReturnType<typeof createPassport>>(null);
	const [ready, setReady] = useState(false);
	const [open, setOpen] = useState(false);

	useEffect(() => {
		const surface = canvas.current;
		const cover = artwork.current;
		if (!surface || !cover) {
			return;
		}
		let disposed = false;
		void Promise.all([import("./passport-scene"), cover.decode()])
			.then(([module]) => {
				if (disposed) {
					return;
				}
				passport.current = module.createPassport(
					surface,
					cover,
					agents.map((agent) => agent.name),
					models.map((model) => model.name),
				);
				setReady(Boolean(passport.current));
			})
			.catch((error: unknown) => {
				console.warn("Using the static DevPass cover", error);
			});
		return () => {
			disposed = true;
			passport.current?.dispose();
			passport.current = null;
		};
	}, []);

	return (
		<div
			className={styles.flight}
			data-open={open}
			data-ready={ready}
			onPointerMove={(event) => {
				if (event.pointerType !== "mouse") {
					return;
				}
				const rect = event.currentTarget.getBoundingClientRect();
				const dx = (event.clientX - rect.left) / rect.width;
				const dy = (event.clientY - rect.top) / rect.height;
				passport.current?.tilt((0.5 - dx) * 2, (dy - 0.5) * 2);
			}}
			onPointerLeave={() => passport.current?.tilt(0, 0)}
		>
			<svg
				aria-hidden="true"
				viewBox="0 0 720 580"
				className={styles.paths}
				fill="none"
			>
				<g stroke="currentColor">
					<ellipse
						cx="360"
						cy="282"
						rx="327"
						ry="155"
						transform="rotate(-22 360 282)"
						strokeDasharray="5 7"
					/>
					<ellipse
						cx="360"
						cy="282"
						rx="319"
						ry="172"
						transform="rotate(28 360 282)"
						strokeDasharray="5 7"
					/>
					<circle cx="360" cy="282" r="251" strokeOpacity=".42" />
					<circle
						cx="360"
						cy="282"
						r="272"
						strokeDasharray="1 11"
						strokeWidth="6"
						opacity=".55"
					/>
				</g>
				<g fill="currentColor">
					<circle cx="108" cy="282" r="4" />
					<circle cx="611" cy="282" r="4" />
					<circle cx="542" cy="456" r="5" />
					<circle cx="219" cy="75" r="4" />
				</g>
			</svg>
			<Plane className={styles.aircraft} aria-hidden />
			<div className={styles.shadow} />
			<div className={styles.book}>
				<Image
					ref={artwork}
					unoptimized
					preload
					src="/devpass/cover.svg"
					alt="DevPass passport with a gold code and globe emblem"
					width={850}
					height={1200}
					className={styles.cover}
				/>
				<canvas ref={canvas} aria-hidden="true" />
			</div>
			<div aria-hidden="true" className={styles.orbit}>
				{[...agents, ...models].map(({ name, icon: Icon }) => (
					<div className={styles.satellite} key={name}>
						<div className={styles.tile}>
							<Icon className={styles.icon} />
						</div>
						<span>{name}</span>
					</div>
				))}
			</div>
			{ready && (
				<button
					className={styles.flip}
					type="button"
					aria-expanded={open}
					onClick={() => {
						passport.current?.turn(!open);
						setOpen(!open);
					}}
				>
					<span className={styles.hint}>
						{open ? (
							<BookX aria-hidden size={15} />
						) : (
							<BookOpen aria-hidden size={15} />
						)}
						{open ? "Close passport" : "Open passport"}
					</span>
					{open && (
						<span className="sr-only">
							Coding agents: {agents.map((a) => a.name).join(", ")}. Model
							families: {models.map((m) => m.name).join(", ")}.
						</span>
					)}
				</button>
			)}
		</div>
	);
}
