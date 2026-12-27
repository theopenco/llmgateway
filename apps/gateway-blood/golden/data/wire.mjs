// Records every command an ioredis client writes, as the strings that go on the wire.
export function watch(Redis, ignored) {
	const seen = [];
	const send = Redis.prototype.sendCommand;
	Redis.prototype.sendCommand = function (command, stream) {
		if (!ignored.has(this)) {
			const entry = [command.name, ...command.args.map(String)];
			entry.reply = command.promise.catch((error) => error);
			seen.push(entry);
		}
		return send.call(this, command, stream);
	};
	return seen;
}
