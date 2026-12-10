import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { safeLines, sanitizeTerminalText } from "../src/sanitize.ts";

// Built from the code point so the source stays readable.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(127);
const C1_CSI = String.fromCharCode(0x9b);

const sgr = (tail: string) => `${ESC}[${tail}m`;

test("sanitize: SGR survives, because it is the colour of the log", () => {
	// systemd's serial console uses the colon sub-parameter form.
	const line = `${sgr("0;1;39m")}Reached target${sgr("0")} ${sgr("0;38:5:245m")}dead${sgr("0")}`;
	assert.equal(sanitizeTerminalText(line), line);
});

test("sanitize: OSC 8 hyperlinks survive with either terminator", () => {
	for (const terminator of [BEL, `${ESC}\\`]) {
		const link = `${ESC}]8;;https://example.com/x${terminator}`;
		assert.equal(sanitizeTerminalText(link), link);
	}
});

test("sanitize: a query, an erase or a cursor move becomes a visible picture", () => {
	// `ESC[6n` is the worst: the terminal answers with the cursor position, in Pi's input stream.
	assert.equal(sanitizeTerminalText(`${ESC}[6n`), "␛[6n");
	assert.equal(sanitizeTerminalText(`${ESC}[2J`), "␛[2J");
	assert.equal(sanitizeTerminalText(`${ESC}[?25l`), "␛[?25l");
	assert.equal(sanitizeTerminalText(`${ESC}[1;1H`), "␛[1;1H");
	assert.equal(sanitizeTerminalText(`boot ${ESC}[K done`), "boot ␛[K done");
});

test("sanitize: the one-byte escapes go too (reset, charset, cursor save)", () => {
	assert.equal(sanitizeTerminalText(`${ESC}c`), "␛c");
	assert.equal(sanitizeTerminalText(`${ESC}(B`), "␛(B");
	assert.equal(sanitizeTerminalText(`${ESC}7`), "␛7");
	assert.equal(sanitizeTerminalText(`${ESC}=`), "␛=");
	assert.equal(sanitizeTerminalText(`${ESC}#8`), "␛#8");
});

test("sanitize: a window title, a clipboard write or a DCS payload is not a link", () => {
	assert.equal(sanitizeTerminalText(`${ESC}]0;owned${BEL}`), "␛]0;owned␇");
	assert.equal(sanitizeTerminalText(`${ESC}]52;c;Zm9v${BEL}`), "␛]52;c;Zm9v␇");
	assert.equal(
		sanitizeTerminalText(`${ESC}P1;2|payload${ESC}\\`),
		"␛P1;2|payload␛\\",
	);
});

test("sanitize: an unterminated sequence never swallows the rest of the line", () => {
	// A truncated OSC must not hide the visible text that follows it.
	assert.equal(sanitizeTerminalText(`${ESC}]0;title`), "␛]0;title");
	assert.equal(sanitizeTerminalText(`${ESC}]0;title\nnext`), "␛]0;title\nnext");
	// Nor does the payload of a half-written CSI.
	assert.equal(sanitizeTerminalText(`${ESC}[38;5;`), "␛[38;5;");
});

test("sanitize: bare controls become their control pictures", () => {
	assert.equal(sanitizeTerminalText(`a${CR}b`), "a␍b");
	assert.equal(sanitizeTerminalText(`a${BEL}b`), "a␇b");
	assert.equal(sanitizeTerminalText(`a${NUL}b`), "a␀b");
	assert.equal(sanitizeTerminalText(`a${DEL}b`), "a␡b");
	assert.equal(sanitizeTerminalText(`a${String.fromCharCode(11)}b`), "a␋b");
});

test("sanitize: a tab expands to the three columns pi-tui counts", () => {
	const sanitized = sanitizeTerminalText(`a${TAB}b`);
	assert.equal(sanitized, "a   b");
	// Padding and the terminal agree on the width, which is the whole point of expanding it.
	assert.equal(visibleWidth(sanitized), 5);
});

test("sanitize: a C1 control is spelled out instead of acted on", () => {
	assert.equal(sanitizeTerminalText(`a${C1_CSI}2Jb`), "a⟨U+009B⟩2Jb");
	assert.equal(
		sanitizeTerminalText(`a${String.fromCharCode(0x85)}b`),
		"a⟨U+0085⟩b",
	);
});

test("sanitize: a newline stays a row separator, CRLF included", () => {
	assert.equal(safeLines(`one${CR}\ntwo\nthree`).join("|"), "one|two|three");
	// A lone CR is a redraw in place: it belongs to its row, as a picture.
	assert.equal(safeLines(`10%${CR}50%`).join("|"), "10%␍50%");
	assert.deepEqual(safeLines(""), [""]);
});

test("sanitize: hostile input leaves no raw control character behind", () => {
	const hostile = [
		`${ESC}[2J${ESC}[H${ESC}[?1049h${ESC}]0;t${BEL}alt screen${ESC}[?1049l`,
		`\u0000\u0001\u0007\u0008\u000b\u000c\u000e\u001f\u007f`,
		`\u0080\u0085\u009b2J\u009f`,
		`${ESC}P${"\u0000".repeat(20)}`,
		`${ESC}]8;;http://x${BEL}link${ESC}]8;;${BEL}`,
		`${ESC}\n${ESC}\n`,
	];
	for (const line of hostile) {
		const rows = safeLines(line);
		for (const row of rows) {
			// Only the two kept families may hold an ESC (or the BEL that ends an OSC 8 link);
			// pi-tui strips exactly those, so what is left has to be plain, measurable text.
			const text = stripTerminalSequences(row);
			for (let i = 0; i < text.length; i++) {
				const code = text.charCodeAt(i);
				assert.ok(
					code >= 0x20 && code !== 0x7f,
					`raw control U+${code.toString(16)} survived in ${JSON.stringify(row)}`,
				);
			}
			// Whatever pi-tui measures is what the terminal will show.
			assert.equal(visibleWidth(row), visibleWidth(text));
		}
	}
});

test("sanitize: applying it twice changes nothing", () => {
	const dirty = `${ESC}[2Jboot${ESC}[0;1;39m ok${ESC}[0m${CR}${TAB}done${ESC}]0;t${BEL}`;
	const once = sanitizeTerminalText(dirty);
	assert.equal(sanitizeTerminalText(once), once);
});
