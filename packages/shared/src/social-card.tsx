import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { ImageResponse } from "next/og";

import {
	AirsideLogo,
	DevPassLogo,
	LoungeLogo,
} from "./components/product-logos";
import { LogoLockup } from "./components/ui/logo";

import type { ReactNode } from "react";

export const ogSize = { width: 1200, height: 630 };
export const ogContentType = "image/png";

const products = {
	llmgateway: { name: "LLM Gateway", Logo: LogoLockup, art: "gateway" },
	lounge: { name: "Lounge", Logo: LoungeLogo, art: "lounge" },
	devpass: { name: "DevPass", Logo: DevPassLogo, art: "devpass" },
	airside: { name: "Airside", Logo: AirsideLogo, art: "airside" },
} as const;

const palettes = {
	gateway: ["#65efff", "#142e91"],
	lounge: ["#ff8293", "#6e185f"],
	airside: ["#ffbd50", "#713516"],
	devpass: ["#c1ff48", "#285732"],
	chip: ["#75caff", "#183d91"],
	guides: ["#caa4ff", "#502487"],
	pricing: ["#65ffcb", "#00534d"],
	release: ["#ffb255", "#892812"],
	create: ["#ff96c6", "#70185d"],
};

export interface SocialCardOptions {
	brand?: keyof typeof products;
	art?: keyof typeof palettes;
	title: string;
	accent?: string;
	eyebrow: string;
	detail?: ReactNode;
	mark?: ReactNode;
	visual?: ReactNode;
}

const directory = join(process.cwd(), "../../packages/shared/assets/og");
let fonts: Promise<Buffer[]> | undefined;
const images = new Map<string, Promise<string>>();

function illustration(art: keyof typeof palettes) {
	const cached = images.get(art);
	if (cached) {
		return cached;
	}
	const image = readFile(join(directory, `${art}.png`)).then(
		(bytes) => `data:image/png;base64,${bytes.toString("base64")}`,
	);
	images.set(art, image);
	return image;
}

function Brand({ brand }: { brand: keyof typeof products }) {
	if (brand === "llmgateway") {
		return <LogoLockup style={{ width: 294, height: 45 }} />;
	}
	const { Logo, name } = products[brand];
	return (
		<div
			style={{
				display: "flex",
				alignItems: "center",
				gap: 12,
				fontSize: 41,
				letterSpacing: "-0.045em",
			}}
		>
			<Logo width={49} height={49} />
			{name}
		</div>
	);
}

export async function socialCard({
	brand = "llmgateway",
	art = products[brand].art,
	title,
	accent,
	eyebrow,
	detail,
	mark,
	visual,
}: SocialCardOptions) {
	fonts ??= Promise.all([
		readFile(join(directory, "fonts/PlusJakartaSans-ExtraBold.ttf")),
		readFile(join(directory, "fonts/GeistMono-Medium.ttf")),
	]);
	const [[bold, mono], image] = await Promise.all([
		fonts,
		visual ? null : illustration(art),
	]);
	const [color, glow] = palettes[art];
	const headline = [title, accent].join(" ").trim();
	const longestWord = Math.max(
		...headline.split(/\s+/).map((word) => word.length),
	);
	const lineLength = Math.max(title.length, accent?.length ?? 0);
	const widthLimit = accent && lineLength <= 16 ? 1020 / lineLength : 96;
	const fontSize = Math.round(
		Math.max(
			42,
			Math.min(
				detail ? 82 : 96,
				widthLimit,
				(detail ? 318 : 440) / Math.sqrt(headline.length),
				980 / longestWord,
			),
		),
	);
	const longTitle = title.length > (detail ? 56 : 96);
	const maxLines = Math.floor((detail ? 214 : 322) / (fontSize * 1.08));
	return new ImageResponse(
		<div
			style={{
				width: "100%",
				height: "100%",
				display: "flex",
				alignItems: "center",
				background: "#090a11",
				backgroundImage: `radial-gradient(590px 530px at 79% 49%, ${glow}, transparent 94%)`,
				color: "#fafafa",
				fontFamily: "Jakarta",
				fontWeight: 800,
			}}
		>
			<div
				style={{
					position: "absolute",
					top: 65,
					left: 68,
					display: "flex",
					alignItems: "center",
				}}
			>
				<Brand brand={brand} />
			</div>
			<div
				style={{
					display: "flex",
					flexDirection: "column",
					width: 600,
					marginLeft: 66,
					marginBottom: 42,
					fontSize,
					lineHeight: 1.08,
					letterSpacing: "-0.038em",
				}}
			>
				<div
					style={{
						...(longTitle
							? { display: "block", lineClamp: maxLines }
							: { textWrap: "balance" as const }),
						wordBreak: longestWord > 22 ? "break-word" : "normal",
					}}
				>
					{title}
				</div>
				{accent && (
					<div
						style={{
							color,
							textWrap: "balance",
						}}
					>
						{accent}
					</div>
				)}
				{detail && (
					<div
						style={{
							display: "flex",
							marginTop: 28,
							fontSize: 29,
							letterSpacing: "-0.02em",
							color,
						}}
					>
						{detail}
					</div>
				)}
			</div>
			<div
				style={{
					display: "flex",
					position: "absolute",
					bottom: 128,
					left: 70,
					alignItems: "center",
					gap: 20,
					color,
				}}
			>
				<div style={{ width: 42, height: 4, background: color }} />
				<div
					style={{
						fontFamily: "Mono",
						fontWeight: 500,
						display: "block",
						fontSize: Math.min(
							24,
							Math.max(18, Math.floor(815 / eyebrow.length)),
						),
						textTransform: "uppercase",
						letterSpacing: "0.06em",
						width: 550,
						lineClamp: 1,
					}}
				>
					{eyebrow}
				</div>
			</div>
			<div
				style={{
					position: "absolute",
					left: 636,
					top: 31,
					width: 568,
					height: 568,
					display: "flex",
					justifyContent: "center",
					alignItems: "center",
				}}
			>
				{[286, 346, 406].map((r) => (
					<div
						key={r}
						style={{
							position: "absolute",
							width: 2 * r,
							height: 2 * r,
							borderRadius: "50%",
							border: `1px solid ${color}`,
							opacity: 0.13,
						}}
					/>
				))}
				{image && <img alt="" width={568} height={568} src={image} />}
				{mark && (
					<div
						style={{
							position: "absolute",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							transform: "rotate(-19deg)",
							color: "white",
						}}
					>
						{mark}
					</div>
				)}
				{visual}
			</div>
		</div>,
		{
			...ogSize,
			fonts: [
				{ name: "Jakarta", weight: 800, data: bold },
				{ name: "Mono", weight: 500, data: mono },
			],
		},
	);
}
