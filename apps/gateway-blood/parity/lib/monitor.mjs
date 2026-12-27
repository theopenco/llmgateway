// Watches one Redis through MONITOR and attributes every command to the process that sent it.
import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";

import { unpacked } from "./packed.mjs";

const run = promisify(execFile);

/** Decodes the argument list of a MONITOR line ("get" "a\"b\xe2…") into strings. */
export function parseArguments(text) {
	const args = [];
	let index = 0;
	while (index < text.length) {
		if (text[index] !== '"') {
			index++;
			continue;
		}
		index++;
		const bytes = [];
		while (text[index] !== '"') {
			if (text[index] !== "\\") {
				bytes.push(text.charCodeAt(index++));
				continue;
			}
			const code = text[index + 1];
			if (code === "x") {
				bytes.push(Number.parseInt(text.slice(index + 2, index + 4), 16));
				index += 4;
				continue;
			}
			const plain = { n: 10, r: 13, t: 9, a: 7, b: 8 }[code];
			bytes.push(plain ?? code.charCodeAt(0));
			index += 2;
		}
		index++;
		args.push(unpacked(Buffer.from(bytes)).toString("utf8"));
	}
	return args;
}

export class Monitor {
	constructor(port) {
		this.port = port;
		this.commands = [];
		this.ignored = new Set();
		this.owners = new Map();
		this.lastAt = 0;
	}

	async start() {
		this.socket = net.connect({ host: "127.0.0.1", port: this.port });
		await new Promise((resolve, reject) => {
			this.socket.once("connect", resolve);
			this.socket.once("error", reject);
		});
		let pending = "";
		this.socket.setEncoding("latin1");
		this.socket.on("data", (text) => {
			pending += text;
			const lines = pending.split("\r\n");
			pending = lines.pop();
			for (const line of lines) {
				this.accept(line);
			}
		});
		this.socket.write("MONITOR\r\n");
	}

	/** Commands of the harness itself never count. */
	ignore(localPort) {
		this.ignored.add(`127.0.0.1:${localPort}`);
	}

	accept(line) {
		const match = /^\+(\d+)\.(\d+) \[(\d+) ([^\]]+)\] (.*)$/s.exec(line);
		if (!match) {
			return;
		}
		const [, seconds, micros, , address, rest] = match;
		// Redis reports commands run inside a script with the address "lua", right after their EVAL.
		const client = address === "lua" ? this.lastClient : address;
		this.lastClient = client;
		if (this.ignored.has(client)) {
			return;
		}
		this.lastAt = Date.now();
		this.commands.push({
			at: Number(seconds) * 1000 + Number(micros) / 1000,
			client,
			lua: address === "lua",
			args: parseArguments(rest),
		});
	}

	/** Maps client addresses to process ids; addresses are stable for a connection's life. */
	async resolveOwners() {
		const unknown = this.commands.some((c) => !this.owners.has(c.client));
		if (!unknown) {
			return;
		}
		const { stdout } = await run("lsof", [
			"-nP",
			`-iTCP:${this.port}`,
			"-sTCP:ESTABLISHED",
			"-Fpn",
		]).catch(() => ({ stdout: "" }));
		let pid;
		for (const line of stdout.split("\n")) {
			if (line.startsWith("p")) {
				pid = Number(line.slice(1));
			} else if (
				line.startsWith("n") &&
				line.endsWith(`->127.0.0.1:${this.port}`)
			) {
				this.owners.set(line.slice(1, line.indexOf("->")), pid);
			}
		}
		for (const command of this.commands) {
			if (!this.owners.has(command.client)) {
				this.owners.set(command.client, 0);
			}
		}
	}

	/** A new process can get the address an old one had, and its commands would count as those of the old one. */
	forgetOwners() {
		this.owners.clear();
	}

	take() {
		const taken = this.commands;
		this.commands = [];
		return taken;
	}

	stop() {
		this.socket?.destroy();
	}
}
