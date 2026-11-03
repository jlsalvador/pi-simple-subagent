/** Live transcript overlay for one subagent. */
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatDuration, formatTokens, oneLine, type Subagent } from "./subagent.ts";

export type ViewerAction = "close" | "send" | "drop";

const STATUS_COLOR = {
	running: "accent",
	done: "success",
	aborted: "warning",
	error: "error",
} as const;

const STATUS_ICON = {
	running: "◉",
	done: "●",
	aborted: "◌",
	error: "✗",
} as const;

/**
 * Show the transcript and resolve with the action chosen by the user.
 * In non-TUI modes (RPC/JSON/print) falls back to a text notification.
 */
export async function openSubagentViewer(
	ctx: ExtensionContext | ExtensionCommandContext,
	subagent: Subagent,
): Promise<ViewerAction> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(plainTranscript(subagent), "info");
		return "close";
	}

	return ctx.ui.custom<ViewerAction>(
		(tui, theme, _keybindings, done) => {
			let scrollTop = 0;
			let follow = true;
			let cachedWidth = -1;
			let cachedLines: string[] = [];
			let layout = { start: 0, end: 0, max: 0 };

			const invalidate = () => {
				cachedWidth = -1;
				cachedLines = [];
			};
			const unsubscribe = subagent.subscribe(() => {
				invalidate();
				tui.requestRender();
			});

			const scrollBy = (delta: number) => {
				scrollTop = Math.max(0, Math.min(layout.max, scrollTop + delta));
				follow = scrollTop >= layout.max;
				invalidate();
				tui.requestRender();
			};

			const textLines = () => {
				const all = [...subagent.lines];
				if (subagent.partial.trim()) all.push(subagent.partial);
				return all.length ? all : ["(waiting for output…)"];
			};

			return {
				render(width: number): string[] {
					if (cachedWidth === width) return cachedLines;

					// The box takes one column on each side, so the content is inset by 2.
					const contentWidth = Math.max(1, width - 2);
					const budget = Math.max(3, Math.min(Math.floor((tui.terminal?.rows ?? 24) * 0.85) - 5, 40));
					const wrapped = textLines().flatMap((line) => {
						const rows = wrapTextWithAnsi(line, contentWidth);
						return rows.length ? rows : [""];
					});

					const height = Math.min(Math.max(3, wrapped.length), budget);
					const max = Math.max(0, wrapped.length - height);
					if (follow) scrollTop = max;
					scrollTop = Math.max(0, Math.min(scrollTop, max));
					layout = { start: scrollTop, end: scrollTop + height, max };

					const body = wrapped
						.slice(layout.start, layout.end)
						.map((line) => boxLine(truncateToWidth(line, contentWidth), contentWidth, theme));
					while (body.length < height) body.push(boxLine("", contentWidth, theme));

					const header = boxLine(truncateToWidth(headerLine(subagent, theme), contentWidth), contentWidth, theme);
					const hint =
						subagent.status === "running"
							? "↑↓ scroll · a abort · s send · d drop · q close"
							: "↑↓ scroll · s follow-up · d drop · q close";
					const footer = boxLine(
						truncateToWidth(theme.fg("dim", `${hint}  ${layout.start + 1}-${layout.end}/${wrapped.length}`), contentWidth),
						contentWidth,
						theme,
					);

					cachedWidth = width;
					cachedLines = [
						boxBorder(width, theme, "top"),
						header,
						...body,
						footer,
						boxBorder(width, theme, "bottom"),
					];
					return cachedLines;
				},
				handleInput(data: string): void {
					if (data === "q" || matchesKey(data, Key.escape)) {
						done("close");
					} else if (data === "a") {
						if (subagent.status === "running") void subagent.abort();
					} else if (data === "s") {
						done("send");
					} else if (data === "d") {
						done("drop");
					} else if (matchesKey(data, Key.up) || data === "k") {
						scrollBy(-1);
					} else if (matchesKey(data, Key.down) || data === "j") {
						scrollBy(1);
					} else if (matchesKey(data, Key.pageUp) || data === "\u0002") {
						scrollBy(-(layout.end - layout.start));
					} else if (matchesKey(data, Key.pageDown) || data === "\u0006") {
						scrollBy(layout.end - layout.start);
					} else if (matchesKey(data, Key.home) || data === "g") {
						scrollTop = 0;
						follow = false;
						invalidate();
						tui.requestRender();
					} else if (matchesKey(data, Key.end) || data === "G") {
						follow = true;
						invalidate();
						tui.requestRender();
					}
				},
				invalidate,
				dispose: unsubscribe,
			};
		},
		{ overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", margin: 1 } },
	);
}

/** One row of the transcript box: a dim `│` on each side, content padded to the inner width. */
function boxLine(content: string, contentWidth: number, theme: Theme): string {
	const visible = visibleWidth(content);
	const gap = contentWidth - visible;
	const padded = gap > 0 ? content + " ".repeat(gap) : content;
	return theme.fg("dim", "│") + padded + theme.fg("dim", "│");
}

/** Top or bottom edge of the transcript box, spanning the full width. */
function boxBorder(width: number, theme: Theme, corner: "top" | "bottom"): string {
	const left = corner === "top" ? "╭" : "╰";
	const right = corner === "top" ? "╮" : "╯";
	return theme.fg("dim", `${left}${"─".repeat(Math.max(0, width - 2))}${right}`);
}

function headerLine(subagent: Subagent, theme: Theme): string {
	const color = STATUS_COLOR[subagent.status];
	const parts = [
		theme.fg(color, `${STATUS_ICON[subagent.status]} ${subagent.id}`),
		theme.fg(color, subagent.status),
		subagent.label,
	];
	if (subagent.model) parts.push(theme.fg("dim", subagent.model));
	const duration = subagent.status === "running" ? Date.now() - subagent.startedAt : subagent.durationMs;
	if (duration > 0) parts.push(theme.fg("dim", formatDuration(duration)));
	if (subagent.tokens) parts.push(theme.fg("dim", `${formatTokens(subagent.tokens)} tok`));
	return parts.join(theme.fg("dim", " · "));
}

function plainTranscript(subagent: Subagent): string {
	const lines = [headerPlain(subagent), "", ...subagent.lines];
	if (subagent.partial.trim()) lines.push(subagent.partial);
	return lines.map((line) => oneLine(line, 160)).join("\n");
}

function headerPlain(subagent: Subagent): string {
	const duration = subagent.status === "running" ? Date.now() - subagent.startedAt : subagent.durationMs;
	const bits = [`${subagent.id} ${subagent.status}`, subagent.label];
	if (subagent.model) bits.push(subagent.model);
	if (duration > 0) bits.push(formatDuration(duration));
	if (subagent.sessionFile) bits.push(subagent.sessionFile);
	return bits.join(" · ");
}
