/**
 * Terminal-safe rendering of untrusted text: a subagent's transcript, its label, its errors.
 *
 * The overlay is a text box, not a terminal emulator. Anything that could move the cursor, retitle
 * the window, reset the terminal or make it answer back is replaced by a visible control picture,
 * so a guest console log (QEMU serial, systemd) cannot desynchronise the frame that draws it.
 * `ESC[6n` is the sharpest case: the real terminal answers with `ESC[row;colR`, and that answer
 * would arrive in Pi as keystrokes.
 *
 * Kept on purpose: SGR (`ESC[...m`), which is the colour of that log, and OSC 8 hyperlinks. Both
 * are measured by pi-tui, so a sanitised row still pads to the exact width of the box; every other
 * sequence is either a no-op for the reader or a hazard.
 */

/** `␀`-style picture of a C0 control. */
const controlPicture = (code: number) => String.fromCharCode(0x2400 + code);
const ESC_PICTURE = controlPicture(0x1b);
const DEL_PICTURE = "\u2421";
/** A bare carriage return sends the cursor back to column 0; a CRLF never reaches here. */
const CR_PICTURE = controlPicture(0x0d);
/** pi-tui counts a tab as three columns, so expanding it here keeps padding in agreement. */
const TAB_SPACES = "   ";

/** `ESC[` parameters and the `m` that closes an SGR: digits, `;` and the `:` sub-parameter form. */
function isSgr(raw: string): boolean {
	if (!raw.startsWith("\x1b[") || !raw.endsWith("m")) return false;
	return printable(
		raw.slice(2, -1),
		(code) => (code >= 0x30 && code <= 0x39) || code === 0x3b || code === 0x3a,
	);
}

/** `ESC]8;params;uri`, terminated by BEL or ST: the only OSC Pi measures and renders as a link. */
function isOsc8(raw: string): boolean {
	if (!raw.startsWith("\x1b]8;")) return false;
	const terminated = raw.endsWith("\x07") || raw.endsWith("\x1b\\");
	if (!terminated) return false;
	const body = raw.slice(4, raw.endsWith("\x07") ? -1 : -2);
	// A separator splits the (informational) parameters from the URI; neither may hide a control.
	return (
		body.includes(";") &&
		printable(body, (code) => code >= 0x20 && code !== 0x7f)
	);
}

function printable(text: string, allowed: (code: number) => boolean): boolean {
	for (let i = 0; i < text.length; i++)
		if (!allowed(text.charCodeAt(i))) return false;
	return true;
}

/** Sanitise one logical string. A line break stays: it separates rows, it does not move a cursor. */
export function sanitizeTerminalText(text: string): string {
	if (!text) return "";
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] as string;
		if (ch === "\n") {
			out += "\n";
			continue;
		}
		if (ch === "\t") {
			out += TAB_SPACES;
			continue;
		}
		if (ch === "\r") {
			out += CR_PICTURE;
			continue;
		}
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			const kept = keptSequenceAt(text, i);
			if (kept) {
				out += kept;
				i += kept.length - 1;
				continue;
			}
			out += ESC_PICTURE;
			continue;
		}
		if (code === 0x7f) {
			out += DEL_PICTURE;
			continue;
		}
		if (code < 0x20) {
			out += controlPicture(code);
			continue;
		}
		// C1 controls (NEL, CSI as a single byte, ...) are invisible and just as dangerous.
		if (code >= 0x80 && code <= 0x9f) {
			out += `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`;
			continue;
		}
		out += ch;
	}
	return out;
}

/**
 * Physical rows of a transcript chunk. `record()` stores whatever the child emitted, so one entry
 * can hold many rows: the box draws one array entry per row, and a stray newline inside one would
 * break it apart. A lone `\r` (a redraw in place) stays inside its row, as a visible picture.
 */
export function safeLines(text: string): string[] {
	return text.split(/\r\n|\n/).map(sanitizeTerminalText);
}

/** The escape sequence at `pos`, only when keeping it cannot affect the terminal's state. */
function keptSequenceAt(text: string, pos: number): string | undefined {
	const next = text[pos + 1];
	if (next === "[") {
		// CSI: parameter bytes, then a final byte. Only SGR is kept; `ESC[2J`, `ESC[?25l` and
		// `ESC[6n` all end elsewhere, and the last one would be answered as input.
		for (let j = pos + 2; j < text.length; j++) {
			const code = text.charCodeAt(j);
			if (code >= 0x40 && code <= 0x7e) {
				const raw = text.slice(pos, j + 1);
				return isSgr(raw) ? raw : undefined;
			}
			if (code < 0x20 || code > 0x7e) return undefined;
		}
		return undefined;
	}
	if (next === "]") {
		// OSC: only hyperlinks are kept; a window title, a clipboard write or an unterminated
		// sequence is not worth the risk.
		const end = oscEnd(text, pos + 2);
		if (end < 0) return undefined;
		const raw = text.slice(pos, end);
		return isOsc8(raw) ? raw : undefined;
	}
	// DCS/APC/PM/SOS and the one-byte escapes (`ESC c` resets the terminal, `ESC(B` swaps the
	// charset, `ESC 7` saves the cursor) are all dropped.
	return undefined;
}

/** Index just past the OSC terminator (BEL or ST), or -1 when the sequence runs into a line break. */
function oscEnd(text: string, from: number): number {
	for (let j = from; j < text.length; j++) {
		const code = text.charCodeAt(j);
		if (code === 0x07) return j + 1;
		if (code === 0x0a) return -1;
		if (code === 0x1b && text[j + 1] === "\\") return j + 2;
	}
	return -1;
}
