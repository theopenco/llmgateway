// Loaded into the TypeScript gateway with `--import`: every connection that would leave this machine
// ends at the scripted provider instead. Only the socket is swapped, so the gateway writes exactly
// the bytes the real provider would get, with the original Host. What was meant to be encrypted
// arrives on a port of its own, which keeps http and https apart.
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";

const PORT = Number(process.env.UPSTREAM_PORT);
const TLS_PORT = PORT - 2;
/** A public address, because the gateway refuses customer URLs that resolve to a private one. */
const SOMEWHERE = "93.184.215.14";

const isLocal = (host) =>
	!host || /^(?:localhost|127\.\d+\.\d+\.\d+|::1)$/.test(host);

const lookup = dns.lookup;
dns.lookup = (host, options, callback) => {
	const done = callback ?? options;
	const wanted = typeof options === "object" ? options : {};
	if (isLocal(host)) {
		return lookup(host, wanted, done);
	}
	process.nextTick(() =>
		wanted.all
			? done(null, [{ address: SOMEWHERE, family: 4 }])
			: done(null, SOMEWHERE, 4),
	);
};

const connect = net.connect;
net.connect = (...args) => {
	const [options] = args;
	return typeof options !== "object" || isLocal(options.host) || options.path
		? connect(...args)
		: connect({ ...options, host: "127.0.0.1", port: PORT, lookup: undefined });
};

tls.connect = () => {
	const socket = connect({ host: "127.0.0.1", port: TLS_PORT });
	socket.alpnProtocol = false;
	socket.once("connect", () => socket.emit("secureConnect"));
	return socket;
};
