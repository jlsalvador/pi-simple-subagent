/** Live transcript overlay for one subagent. */
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatDuration, formatTokens, oneLine, type Subagent } from "./subagent.ts";

export type ViewerAction = "close" | "send" | "drop";

/** What the viewer resolves with: the chosen action plus the agent index the user ended on. */
export interface ViewerResult {
	action: ViewerAction;
	index: number;
}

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
 * `subagents` is the shared live list; `initialIndex` is the agent to start on.
 * In non-TUI modes (RPC/JSON/print) falls back to a text notification.
 */
export async function openSubagentViewer(
	ctx: ExtensionContext | ExtensionCommandContext,
	subagents: Subagent[],
	initialIndex: number,
): Promise<ViewerResult> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(plainTranscript(subagents[initialIndex] ?? subagents[0]), "info");
		return { action: "close", index: 0 };
	}

	return ctx.ui.custom<ViewerResult>(
		(tui, theme, _keybindings, done) => {
			let index = Math.max(0, Math.min(initialIndex, subagents.length - 1));
			let scrollTop = 0;
			let follow = true;
			let cachedWidth = -1;
			let cachedLines: string[] = [];
			let layout = { start: 0, end: 0, max: 0 };
			let unsubscribe: (() => void) | null = null;

			const invalidate = () => {
				cachedWidth = -1;
				cachedLines = [];
			};
			const subscribe = () => {
				unsubscribe?.();
				unsubscribe = subagents[index].subscribe(() => {
					invalidate();
					tui.requestRender();
				});
			};
			subscribe();

			// The shared list can shrink (cap eviction); never let `index` run off the end.
			const current = () => subagents[Math.min(index, subagents.length - 1)];

			const setAgent = (delta: number) => {
				const next = Math.max(0, Math.min(subagents.length - 1, index + delta));
				if (next === index) return;
				index = next;
				scrollTop = 0;
				follow = true;
				invalidate();
				subscribe();
				tui.requestRender();
			};

			const scrollBy = (delta: number) => {
				scrollTop = Math.max(0, Math.min(layout.max, scrollTop + delta));
				follow = scrollTop >= layout.max;
				invalidate();
				tui.requestRender();
			};

			const textLines = () => {
				const s = current();
				const all = [...s.lines];
				if (s.partial.trim()) all.push(s.partial);
				return all.length ? all : ["(waiting for output…)"];
			};

			return {
				render(width: number): string[] {
					if (cachedWidth === width) return cachedLines;
					const s = current();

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

					const header = boxLine(truncateToWidth(headerLine(s, theme), contentWidth), contentWidth, theme);
					const actions = s.status === "running" ? "a abort · s send" : "s follow-up";
					const footerText = `←→ agent · ↑↓/PgUp/PgDn scroll · ${actions} · d drop · q/x close  ·  #${index + 1}/${subagents.length}  ${layout.start + 1}-${layout.end}/${wrapped.length}`;
					const footer = boxLine(truncateToWidth(theme.fg("dim", footerText), contentWidth), contentWidth, theme);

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
					if (data === "q" || data === "x" || matchesKey(data, Key.escape)) {
						done({ action: "close", index });
					} else if (matchesKey(data, Key.left)) {
						setAgent(-1);
					} else if (matchesKey(data, Key.right)) {
						setAgent(1);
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
					} else if (data === "a") {
						if (current().status === "running") void current().abort();
					} else if (data === "s") {
						done({ action: "send", index });
					} else if (data === "d") {
						done({ action: "drop", index });
					}
				},
				invalidate,
				dispose: () => {
					unsubscribe?.();
					unsubscribe = null;
				},
			};
		},
		{
			overlay: true,
			overlayOptions: {
				width: "60%",
				maxHeight: "85%",
				margin: 1,
				anchor: "top-right",
			},
		},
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
