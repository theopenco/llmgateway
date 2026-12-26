// Conversations with pictures, recordings and documents, in every place the schema lets them stand.

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const base64 = (text, encoding = "utf8") =>
	Buffer.from(text, encoding).toString("base64");

const text = (value, over) => ({ type: "text", text: value, ...over });
const image = (url, detail) => ({
	type: "image_url",
	image_url: { url, ...(detail && { detail }) },
});
const png = image(`data:image/png;base64,${PNG}`);
const audio = (format, data = "UklGRg==") => ({
	type: "input_audio",
	input_audio: { data, format },
});
const file = (file_data, filename) => ({
	type: "file",
	file: { ...(filename !== undefined && { filename }), file_data },
});
const pdf = file(`data:application/pdf;base64,${base64("%PDF-1.4")}`, "a.pdf");
const user = (...content) => ({ role: "user", content });
const call = (id) => ({
	id,
	type: "function",
	function: { name: `f_${id}`, arguments: '{"a":1}' },
});
const calling = (...ids) => ({
	role: "assistant",
	content: null,
	tool_calls: ids.map(call),
});
const result = (id, ...content) => ({
	role: "tool",
	content,
	tool_call_id: id,
});
const marked = { cache_control: { type: "ephemeral" } };
const only = (...parts) => [user(...parts)];

/** What the hosts of these pictures answer. Literal addresses need no name server. */
const HOST = "https://93.184.216.34";
export const HOSTED = {
	[`${HOST}/a.png`]: ["image/png", PNG],
	[`${HOST}/b.jpg`]: [
		"IMAGE/JPEG; charset=binary",
		base64("\xff\xd8\xffjpeg", "latin1"),
	],
	[`${HOST}/two-types.png`]: ["image/png, image/png", PNG],
	[`${HOST}/download`]: ["application/octet-stream", PNG],
	[`${HOST}/none`]: ["", base64("GIF89a", "latin1")],
};
const remote = Object.keys(HOSTED);

export const conversations = [
	["picture", only(text("What is it?"), png)],
	["picture alone", only(png)],
	[
		"pictures with details",
		only(
			image(png.image_url.url, "low"),
			text("a"),
			image(png.image_url.url, "high"),
		),
	],
	["blank text beside a picture", only(text(""), png, text(" "))],
	["jpeg", only(image("data:image/jpeg;base64,/9j/AA=="))],
	["jpg", only(image("data:image/jpg;base64,/9j/AA=="))],
	[
		"bmp and svg",
		only(
			image("data:image/bmp;base64,Qk0="),
			image("data:image/svg+xml,%3Csvg%2F%3E"),
			text("a"),
		),
	],
	[
		"bmp alone",
		[...only(image("data:image/bmp;base64,Qk0=")), ...only(text("b"))],
	],
	[
		"svg in letters",
		only(
			image(
				"data:image/svg+xml;charset=utf-8,<svg>\u00e4%C3%A4%F0%9F%98%80</svg>",
			),
			text("a"),
		),
	],
	["shouted", only(image(`DATA:Image/PNG;x=y;BASE64,${PNG}`), text("a"))],
	[
		"generic png",
		only(image(`data:application/octet-stream;base64,${PNG}`), text("a")),
	],
	[
		"generic webp",
		only(
			image(`data:Binary/Octet-Stream;base64,${base64("RIFF1234WEBPVP8 ")}`),
			text("a"),
		),
	],
	[
		"generic junk",
		only(image("data:application/octet-stream;base64,AAAA"), text("a")),
	],
	[
		"generic svg",
		only(
			image(`data:application/octet-stream;base64,${base64("<svg/>")}`),
			text("a"),
		),
	],
	[
		"escapes in the data",
		only(image('data:image/png;base64,ab"\n\\cd'), text("a")),
	],
	["no comma", only(image("data:image/png;base64"), text("a"))],
	["no picture", only(image("data:text/plain;base64,YQ=="), text("a"))],
	["no type", only(image("data:,a"), text("a"))],
	["bad escape", only(image("data:image/svg+xml,%E4a"), text("a"))],
	["cut escape", only(image("data:image/svg+xml,a%4"), text("a"))],
	["surrogate escape", only(image("data:image/svg+xml,%ED%A0%80"), text("a"))],
	["empty data", only(image("data:image/png;base64,"), text("a"))],
	["empty url", only(image(""), text("a"))],
	["plain http", only(image("http://93.184.216.34/a.png"), text("a"))],
	["no url at all", only(image("picture.png"), text("a"))],
	[
		"on the limit",
		only(image(`data:image/png;base64,${"A".repeat(2_796)}Aw==`), text("a")),
	],
	[
		"above the limit",
		only(image(`data:image/png;base64,${"A".repeat(2_800)}`), text("a")),
	],
	[
		"far above the limit",
		only(image(`data:image/png;base64,${"A".repeat(200_000)}`), text("a")),
	],
	[
		"above the limit but short",
		only(image(`data:image/png;base64,${"\u00e4".repeat(1_500)}`), text("a")),
	],
	["hosted", only(text("a"), image(remote[0], "auto"), text("b"))],
	["hosted ones", only(...remote.map((url) => image(url)), text("b"))],
	[
		"hosted twice",
		[
			...only(image(remote[0])),
			...only(image(remote[0]), png, image(remote[1])),
			...only(text("c")),
		],
	],
	[
		"hosted, then refused",
		[...only(image(remote[0])), ...only(text("a"), image("data:,a"))],
	],
	[
		"earlier pictures",
		[
			...only(png, text("a")),
			{ role: "assistant", content: "b" },
			...only(png, text("c")),
		],
	],
	[
		"picture before the talk",
		[{ role: "system", content: [text("s"), png] }, ...only(text("a"))],
	],
	[
		"picture from the developer",
		[{ role: "developer", content: [text("s"), png] }, ...only(text("a"))],
	],
	[
		"picture in a late system message",
		[
			...only(text("a")),
			{ role: "assistant", content: "b" },
			{ role: "system", content: [text("s"), png] },
			...only(text("c")),
		],
	],
	[
		"late system message in its place",
		[
			...only(text("a")),
			{ role: "system", content: [text("s"), png] },
			{ role: "assistant", content: "b" },
			...only(text("c")),
		],
	],
	[
		"picture in an answer",
		[
			...only(text("a")),
			{ role: "assistant", content: [text("b"), png] },
			...only(text("c")),
		],
	],
	[
		"nothing but a picture in an answer",
		[
			...only(text("a")),
			{ role: "assistant", content: [png] },
			...only(text("c")),
		],
	],
	[
		"picture beside calls",
		[
			...only(text("a")),
			{ ...calling("1"), content: [text("b"), png] },
			result("1", text("r")),
		],
	],
	[
		"picture from a tool",
		[...only(text("a")), calling("1"), result("1", text("r"), png)],
	],
	[
		"nothing but a picture from a tool",
		[...only(text("a")), calling("1"), result("1", png)],
	],
	[
		"pictures from tools",
		[
			...only(text("a")),
			calling("1", "2", "3"),
			result("1", png, text("")),
			{ ...result("2"), content: "r" },
			result("3", text("x", marked), image(remote[0], "low"), text("y")),
			...only(text("next"), png),
		],
	],
	[
		"pictures from tools, then a text",
		[
			...only(text("a")),
			calling("1"),
			result("1", png),
			{ role: "user", content: "next" },
		],
	],
	[
		"pictures from tools, then nothing",
		[
			...only(text("a")),
			calling("1"),
			result("1", png),
			{ role: "user", content: "" },
		],
	],
	[
		"pictures from tools, then an answer",
		[
			...only(text("a")),
			calling("1"),
			result("1", png),
			{ role: "assistant", content: "b" },
			...only(text("c")),
		],
	],
	[
		"other things from a tool",
		[
			...only(text("a")),
			calling("1", "2"),
			result("1", png, audio("wav"), pdf),
			result("2", text("r"), pdf, audio("mp3")),
		],
	],
	[
		"bad picture from a tool",
		[
			...only(text("a")),
			calling("1"),
			result("1", text("r"), image("data:,a")),
		],
	],
	[
		"markers around pictures",
		[
			...only(text("a", marked), png, text("b", marked)),
			{ role: "assistant", content: "c" },
			...only(png),
		],
	],
	[
		"long texts around pictures",
		[
			...only(text("l".repeat(20_000)), png),
			{ role: "assistant", content: "c" },
			...only(text("m".repeat(20_000)), png),
		],
	],
	...[
		"wav",
		"mp3",
		"aiff",
		"aac",
		"ogg",
		"flac",
		"m4a",
		"mpeg",
		"mpga",
		"mp4",
		"pcm",
		"webm",
	].map((format) => [`recording in ${format}`, only(text("a"), audio(format))]),
	[
		"recordings with urls",
		only(
			audio("wav", "DATA:audio/wav;base64,AA=="),
			audio("wav", "https://a.example/b.wav"),
			audio("wav", 'a"b'),
			audio("mp3", ""),
		),
	],
	["pdf", only(text("a"), pdf)],
	[
		"pdf without a name",
		only(file("data:Application/PDF;name=x;base64,JVBERg=="), text("a")),
	],
	[
		"pdf with an odd name",
		only(
			file("data:application/pdf;base64,JVBERg==", ' \u00a0"a"\n '),
			file("data:application/pdf;base64,JVBERg==", "  "),
		),
	],
	[
		"text document",
		only(
			file(
				`data:text/markdown;base64,${base64('# T\u00e4 \u{1f600}\n"x"')}`,
				"a.md",
			),
			text("a"),
		),
	],
	[
		"text document in the wrong letters",
		only(
			file(
				`data:text/plain;base64,${base64("a\xe4\xf0\x9f\x98b\xed\xa0\x80\xc0\x80c", "latin1")}`,
			),
			text("a"),
		),
	],
	[
		"text document in loose base64",
		only(file("data:text/plain;base64,YW Jj-_8*ZGVm=ignored"), text("a")),
	],
	[
		"blank document",
		only(file(`data:text/plain;base64,${base64(" \n\u00a0")}`), text("a")),
	],
	["empty document", only(file("data:application/pdf;base64,"), text("a"))],
	[
		"word document",
		only(file("data:application/MSWord;base64,AAAA", "a.doc"), text("a")),
	],
	["document in letters", only(file("data:text/plain,abc"), text("a"))],
	["document without a type", only(file("data:;base64,YQ=="), text("a"))],
	["document from a host", only(file("https://a.example/b.pdf"), text("a"))],
	[
		"document by id",
		only({ type: "file", file: { file_id: "file_1" } }, text("a")),
	],
	[
		"document by id and name",
		only(
			{
				type: "file",
				file: { filename: "a", file_data: "", file_id: "file_1" },
			},
			text("a"),
		),
	],
	["everything", only(text("a"), png, pdf, audio("wav"), text("b"))],
];
