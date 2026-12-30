import * as THREE from "three";

const width = 2.92;
const height = width * (1200 / 850);
const half = width / 2;

function outline(w: number, h: number, radius: number) {
	const x = w / 2;
	const y = h / 2;
	const shape = new THREE.Shape();
	shape.moveTo(-x + radius, -y);
	shape.lineTo(x - radius, -y);
	shape.quadraticCurveTo(x, -y, x, -y + radius);
	shape.lineTo(x, y - radius);
	shape.quadraticCurveTo(x, y, x - radius, y);
	shape.lineTo(-x + radius, y);
	shape.quadraticCurveTo(-x, y, -x, y - radius);
	shape.lineTo(-x, -y + radius);
	shape.quadraticCurveTo(-x, -y, -x + radius, -y);
	return shape;
}

function printedPage(title: string, stamps: readonly string[], left: boolean) {
	const page = document.createElement("canvas");
	page.width = 850;
	page.height = 1200;
	const ctx = page.getContext("2d")!;
	const paper = ctx.createLinearGradient(left ? 850 : 0, 0, left ? 0 : 850, 0);
	paper.addColorStop(0, "#ac9e83");
	paper.addColorStop(0.1, "#f6edd6");
	paper.addColorStop(1, "#fffbed");
	ctx.fillStyle = paper;
	ctx.fillRect(0, 0, 850, 1200);
	ctx.strokeStyle = "#42777321";
	ctx.lineWidth = 2;
	ctx.strokeRect(38, 38, 774, 1124);
	for (let i = 0; i < 80; i++) {
		ctx.beginPath();
		ctx.ellipse(425, 590, 344, 182, i / 25, 0, Math.PI * 2);
		ctx.stroke();
	}
	ctx.textAlign = "center";
	ctx.fillStyle = "#144839";
	ctx.font = "bold 34px monospace";
	ctx.letterSpacing = "6px";
	ctx.fillText(title, 425, 130);
	ctx.font = "24px monospace";
	ctx.fillText(left ? "DEVPASS  /  01" : "DEVPASS  /  02", 425, 1100);
	const colors = ["#15549a", "#b44b25", "#096346"];
	stamps.forEach((name, i) => {
		ctx.save();
		ctx.translate([370, 475, 390][i], [325, 593, 861][i]);
		ctx.rotate([-0.135, 0.097, -0.07][i] * (left ? 1 : -1));
		ctx.strokeStyle = colors[left ? i : 2 - i];
		ctx.fillStyle = ctx.strokeStyle;
		ctx.lineWidth = 8;
		ctx.beginPath();
		ctx.roundRect(-280, -106, 560, 212, i === 1 ? 105 : 28);
		ctx.stroke();
		ctx.letterSpacing = "1px";
		ctx.font = "bold 58px monospace";
		ctx.fillText(name, 0, 6, 508);
		ctx.font = "bold 24px monospace";
		ctx.fillText(left ? "★  CODING AGENT  ★" : "★  MODEL FAMILY  ★", 0, 58);
		ctx.restore();
	});
	return new THREE.CanvasTexture(page);
}

export function createPassport(
	canvas: HTMLCanvasElement,
	cover: HTMLImageElement,
	agents: readonly string[],
	models: readonly string[],
	onReadyChange: (ready: boolean) => void,
) {
	const context = canvas.getContext("webgl2", {
		alpha: true,
		antialias: true,
		powerPreference: "low-power",
	});
	if (!context) {
		return null;
	}
	const renderer = new THREE.WebGLRenderer({
		canvas,
		context,
		alpha: true,
		antialias: true,
	});
	const scene = new THREE.Scene();
	const camera = new THREE.OrthographicCamera(-3.6, 3.6, 2.9, -2.9, 0.1, 25);
	camera.position.z = 10;
	const book = new THREE.Group();
	const hinge = new THREE.Group();
	const lid = new THREE.Group();
	scene.add(book);
	book.add(hinge);
	hinge.add(lid);
	hinge.position.set(-half, 0, 0.105);
	lid.position.x = half;
	const print = document.createElement("canvas");
	print.width = cover.naturalWidth;
	print.height = cover.naturalHeight;
	print.getContext("2d")!.drawImage(cover, 0, 0, print.width, print.height);
	const coverMap = new THREE.CanvasTexture(print);
	const leftMap = printedPage("AGENTS", agents, true);
	const rightMap = printedPage("MODELS", models, false);
	const textures = [coverMap, leftMap, rightMap];
	for (const texture of textures) {
		texture.colorSpace = THREE.SRGBColorSpace;
		texture.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 8);
	}
	const leather = new THREE.MeshStandardMaterial({
		color: 0x074534,
		roughness: 0.52,
	});
	const paper = new THREE.MeshStandardMaterial({
		color: 0xf4ddac,
		roughness: 0.86,
	});
	const edge = new THREE.MeshStandardMaterial({ color: 0xad9265 });
	const front = new THREE.MeshPhongMaterial({
		map: coverMap,
		bumpMap: coverMap,
		bumpScale: 0.018,
		shininess: 30,
		specular: 0x10201a,
	});
	const inside = new THREE.MeshBasicMaterial({ map: leftMap });
	const page = new THREE.MeshBasicMaterial({ map: rightMap });
	const coverShape = outline(width, height, 0.12);
	const block = new THREE.ExtrudeGeometry(coverShape, {
		depth: 0.032,
		bevelSegments: 4,
		bevelSize: 0.018,
		bevelThickness: 0.014,
	});
	const pages = new THREE.ExtrudeGeometry(
		outline(width - 0.068, height - 0.085, 0.085),
		{ depth: 0.025, bevelEnabled: false },
	);
	const face = new THREE.ShapeGeometry(coverShape);
	const positions = face.attributes.position;
	for (let i = 0; i < positions.count; i++) {
		const u = positions.getX(i) / width;
		const v = positions.getY(i) / height;
		face.attributes.uv.setXY(i, u + 0.5, v + 0.5);
	}
	function layer(
		parent: THREE.Group,
		geometry: THREE.BufferGeometry,
		material: THREE.Material,
		z: number,
	) {
		const mesh = new THREE.Mesh(geometry, material);
		mesh.position.z = z;
		parent.add(mesh);
		return mesh;
	}
	layer(book, block, leather, -0.15);
	for (let i = 0; i < 8; i++) {
		const offset = i * 0.025;
		layer(book, pages, i % 2 ? paper : edge, offset - 0.11);
	}
	layer(book, face, page, 0.093).scale.set(0.977, 0.98, 1);
	layer(lid, block, leather, 0);
	layer(lid, face, front, 0.047);
	const insideCover = layer(lid, face, inside, -0.016);
	insideCover.rotation.y = Math.PI;
	insideCover.scale.set(0.965, 0.974, 1);
	const spine = new THREE.CylinderGeometry(0.124, 0.124, height - 0.09, 24);
	layer(book, spine, leather, 0).position.x = -half + 0.083;
	const key = new THREE.DirectionalLight(0xfff6dc, 2.1);
	key.position.set(-3, 4, 5);
	const rim = new THREE.DirectionalLight(0xb9ffed, 1.3);
	rim.position.set(4, 1, -1);
	scene.add(new THREE.HemisphereLight(0xffffff, 0xd1e4dc, 1.65), key, rim);
	let angle = 0;
	let target = 0;
	let x = 0;
	let y = 0;
	let frame = 0;
	let painted = false;
	let last = 0;
	const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
	function render(time: number) {
		frame = 0;
		if (renderer.getContext().isContextLost()) {
			return;
		}
		const dt = Math.min((time - last) / 1000, 0.05);
		last = time;
		angle = reduce.matches
			? target
			: THREE.MathUtils.damp(angle, target, 7, dt);
		const amount = THREE.MathUtils.smoothstep(angle, 0, 1);
		hinge.rotation.y = amount * (-Math.PI + 0.065);
		book.scale.setScalar(THREE.MathUtils.lerp(1, 0.895, amount));
		book.position.x = amount * half * book.scale.x;
		const tilt = THREE.MathUtils.lerp(1, 0.15, amount);
		const pitchInput = y * 0.18;
		const yawInput = x * 0.33;
		const rollInput = x * 0.035;
		const pitch = pitchInput - THREE.MathUtils.lerp(0, 0.23, tilt);
		const yaw = yawInput - THREE.MathUtils.lerp(0, 0.38, tilt);
		book.rotation.x = reduce.matches
			? pitch
			: THREE.MathUtils.damp(book.rotation.x, pitch, 8, dt);
		book.rotation.y = reduce.matches
			? yaw
			: THREE.MathUtils.damp(book.rotation.y, yaw, 8, dt);
		book.rotation.z = rollInput - THREE.MathUtils.lerp(0, 0.17, tilt);
		renderer.render(scene, camera);
		if (!painted) {
			painted = true;
			onReadyChange(true);
		}
		if (
			Math.abs(angle - target) > 0.001 ||
			Math.abs(book.rotation.x - pitch) > 0.001 ||
			Math.abs(book.rotation.y - yaw) > 0.001
		) {
			request();
		}
	}
	function request() {
		if (!frame) {
			frame = requestAnimationFrame(render);
		}
	}
	function onContextLost() {
		painted = false;
		onReadyChange(false);
	}
	canvas.addEventListener("webglcontextlost", onContextLost);
	canvas.addEventListener("webglcontextrestored", request);
	const resize = new ResizeObserver(() => {
		const ratio = Math.min(window.devicePixelRatio, 2);
		renderer.setSize(
			canvas.clientWidth * ratio,
			canvas.clientHeight * ratio,
			false,
		);
		request();
	});
	resize.observe(canvas);
	book.rotation.set(-0.23, -0.38, -0.17);
	request();
	return {
		turn(open: boolean) {
			target = open ? 1 : 0;
			request();
		},
		tilt(dx: number, dy: number) {
			x = reduce.matches ? 0 : dx;
			y = reduce.matches ? 0 : dy;
			request();
		},
		dispose() {
			canvas.removeEventListener("webglcontextlost", onContextLost);
			canvas.removeEventListener("webglcontextrestored", request);
			resize.disconnect();
			cancelAnimationFrame(frame);
			for (const resource of [
				block,
				pages,
				face,
				spine,
				leather,
				paper,
				edge,
				front,
				inside,
				page,
				...textures,
			]) {
				resource.dispose();
			}
			renderer.dispose();
		},
	};
}
