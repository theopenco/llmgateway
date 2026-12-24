import { usePalette } from "@/lib/colors";
import LoungeSymbol from "@/native/LoungeSymbolNativeComponent";

import type { ColorName } from "@/lib/colors";

// SF Symbol for each name, with a stand-in for older systems where needed.
export const symbols = {
	menu: ["line.3.horizontal"],
	"new-chat": ["square.and.pencil"],
	plus: ["plus"],
	mic: ["mic"],
	"mic-off": ["mic.slash"],
	waveform: ["waveform"],
	"arrow-up": ["arrow.up"],
	stop: ["stop.fill"],
	close: ["xmark"],
	"chevron-down": ["chevron.down"],
	"chevron-right": ["chevron.right"],
	"chevron-left": ["chevron.left"],
	"chevron-up-down": ["chevron.up.chevron.down"],
	copy: ["doc.on.doc"],
	edit: ["pencil"],
	check: ["checkmark"],
	"check-circle": ["checkmark.circle.fill"],
	search: ["magnifyingglass"],
	history: ["clock"],
	settings: ["gearshape"],
	sliders: ["slider.horizontal.3"],
	user: ["person.crop.circle"],
	users: ["person.2"],
	chat: ["bubble.left"],
	group: ["bubble.left.and.bubble.right"],
	compare: ["rectangle.split.2x1"],
	image: ["photo"],
	photos: ["photo.on.rectangle"],
	camera: ["camera"],
	video: ["film"],
	audio: ["speaker.wave.2"],
	decide: ["checklist", "list.bullet"],
	phone: ["phone"],
	"phone-down": ["phone.down.fill"],
	canvas: ["paintbrush.pointed", "paintbrush"],
	transcript: ["captions.bubble"],
	skills: ["wand.and.stars"],
	connectors: ["puzzlepiece.extension"],
	escape: ["door.left.hand.open", "arrow.right.square"],
	sparkles: ["sparkles"],
	globe: ["globe"],
	star: ["star"],
	"star-filled": ["star.fill"],
	folder: ["folder"],
	grid: ["square.grid.2x2"],
	attachment: ["paperclip"],
	document: ["doc.text"],
	more: ["ellipsis"],
	retry: ["arrow.clockwise"],
	share: ["square.and.arrow.up"],
	download: ["square.and.arrow.down"],
	fork: ["arrow.triangle.branch"],
	pin: ["pin"],
	"pin-off": ["pin.slash"],
	archive: ["archivebox"],
	restore: ["tray.and.arrow.up"],
	trash: ["trash"],
	flag: ["flag"],
	block: ["hand.raised"],
	hidden: ["eye.slash"],
	visible: ["eye"],
	brain: ["brain", "brain.head.profile"],
	bolt: ["bolt"],
	pinpoint: ["mappin.and.ellipse"],
	lock: ["lock"],
	shield: ["checkmark.shield"],
	moon: ["moon"],
	sun: ["sun.max"],
	appearance: ["circle.lefthalf.filled"],
	info: ["info.circle"],
	help: ["questionmark.circle"],
	mail: ["envelope"],
	link: ["link"],
	play: ["play.fill"],
	pause: ["pause.fill"],
	back10: ["gobackward.10"],
	forward10: ["goforward.10"],
	next: ["forward.end"],
	previous: ["backward.end"],
	warning: ["exclamationmark.triangle"],
	diamond: ["diamond.fill"],
	trophy: ["trophy", "rosette"],
	flame: ["flame"],
	calendar: ["calendar"],
	building: ["building.2"],
	leave: ["rectangle.portrait.and.arrow.right"],
	incognito: ["eyeglasses"],
	key: ["key"],
	text: ["text.alignleft"],
	frame: ["rectangle.dashed"],
	aspect: ["aspectratio"],
	timer: ["timer"],
	quality: ["dial.high", "dial.max"],
	stack: ["square.stack"],
	code: ["curlybraces"],
	eye: ["eye"],
	document2: ["doc.viewfinder"],
} satisfies Record<string, [string, string?]>;

export type IconName = keyof typeof symbols;

export function symbolName(name: IconName) {
	return symbols[name][0];
}

export function Icon({
	name,
	size = 22,
	color = "text",
	weight = "regular",
}: {
	name: IconName;
	size?: number;
	color?: ColorName;
	weight?: "light" | "regular" | "medium" | "semibold" | "bold";
}) {
	const palette = usePalette();
	const [symbol, fallback]: [string, string?] = symbols[name];
	return (
		<LoungeSymbol
			name={symbol}
			fallback={fallback}
			pointSize={size * 0.82}
			weight={weight}
			tint={palette[color]}
			accessible={false}
			accessibilityElementsHidden
			importantForAccessibility="no-hide-descendants"
			pointerEvents="none"
			style={{ width: size, height: size }}
		/>
	);
}
