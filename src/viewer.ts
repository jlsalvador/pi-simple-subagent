/** Live transcript overlay for one subagent. */
import type {
	ExtensionCommandContext,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Key,
	matchesKey,
	type OverlayHandle,
	type OverlayOptions,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { safeLines, sanitizeTerminalText } from "./sanitize.ts";
import {
	formatDuration,
	oneLine,
	type Subagent,
	type SubagentStatus,
} from "./subagent.ts";

export type ViewerAction = "close" | "send" | "delete";

/** What the viewer resolves with: the chosen action plus the agent index the user ended on. */
export interface ViewerResult {
	action: ViewerAction;
	index: number;
}

/** What the viewer needs from the extension beyond the shared list itself. */
export interface ViewerOptions {
	/**
	 * Subscribe to changes of the shared list — a subagent added or removed while the overlay is
	 * open — and return the unsubscribe. Without it the overlay only follows agents it saw at open.
	 */
	onListChange?: (listener: () => void) => () => void;
}

const STATUS_COLOR = {
	running: "accent",
	done: "success",
	stopped: "warning",
	killed: "error",
	error: "error",
} as const;

/** Single-glyph ellipsis used by every truncation, matching `oneLine` in subagent.ts. */
const ELLIPSIS = "…";

// Fullscreen frame margins: 1 line/column on each side, plus extra space at the
// bottom so the terminal dock (input editor + footer) stays visible.
const FULLSCREEN_MARGINS = { top: 1, left: 1, right: 1, bottom: 6 } as const;
// The terminal must be this big before fullscreen is allowed.
const FULLSCREEN_MIN_CONTENT_WIDTH = 100;
const FULLSCREEN_MIN_CONTENT_HEIGHT = 34;

// List rows shown in normal mode; fullscreen fills whatever fits.
const LIST_VISIBLE_ROWS = 14;
const STATUS_ICON = {
	running: "◉",
	done: "●",
	stopped: "◌",
	killed: "⊘",
	error: "✗",
} as const;

/**
 * `d` becomes delete for the settled states only: `done`, `stopped` and `killed`. Deleting
 * disposes the process itself, so nothing has to be killed first; an `error` entry (the child
 * died mid-turn) only leaves `/subagents` through eviction or shutdown.
 */
const isDeletable = (status: SubagentStatus): boolean =>
	status === "done" || status === "stopped" || status === "killed";

/**
 * Show the transcript and resolve with the action chosen by the user.
 * `subagents` is the shared live list; `initialIndex` is the agent to start on. The list can grow
 * or shrink while the overlay is open: `options.onListChange` is what tells the viewer so.
 * In non-TUI modes (RPC/JSON/print) falls back to a text notification.
 */
export async function openSubagentViewer(
	ctx: ExtensionContext | ExtensionCommandContext,
	subagents: Subagent[],
	initialIndex: number,
	options: ViewerOptions = {},
): Promise<ViewerResult> {
	if (subagents.length === 0 && ctx.mode !== "tui") {
		ctx.ui.notify("No subagents in this session yet.", "info");
		return { action: "close", index: 0 };
	}

	if (ctx.mode !== "tui") {
		ctx.ui.notify(
			plainTranscript(subagents[initialIndex] ?? subagents[0]),
			"info",
		);
		return { action: "close", index: 0 };
	}

	let currentHandle: OverlayHandle | null = null;
	return ctx.ui.custom<ViewerResult>(
		(tui, theme, _keybindings, done) => {
			// Newest first: rows count backwards through the shared list, which stays
			// append-ordered because the extension evicts the oldest entry from its front.
			const rowAt = (row: number): Subagent | undefined =>
				subagents[subagents.length - 1 - row];
			const rowOf = (agentIndex: number): number =>
				subagents.length - 1 - agentIndex;
			// `index` is a list row; `ViewerResult.index` is an index into `subagents`.
			let index = Math.max(
				0,
				Math.min(rowOf(initialIndex), subagents.length - 1),
			);
			let mode: "list" | "detail" = "list";
			let listTop = 0;
			let listHeight = 3;
			let scrollTop = 0;
			let follow = true;
			let cachedWidth = -1;
			let cachedLines: string[] = [];
			let layout = { start: 0, end: 0, max: 0 };
			let lastContentWidth = 1;
			let wrap = true;
			let fullscreen = false;
			let notice: string | undefined;
			let component: Component & { dispose(): void };

			// One source of truth for the terminal size: the TUI's terminal when
			// available (it also covers tests and non-tty hosts), stdout otherwise.
			const terminalSize = () => ({
				columns: tui.terminal?.columns ?? process.stdout.columns ?? 0,
				rows: tui.terminal?.rows ?? process.stdout.rows ?? 0,
			});

			const canFullscreen = () => {
				const { columns: cols, rows } = terminalSize();
				return (
					cols - FULLSCREEN_MARGINS.left - FULLSCREEN_MARGINS.right >=
						FULLSCREEN_MIN_CONTENT_WIDTH &&
					rows - FULLSCREEN_MARGINS.top - FULLSCREEN_MARGINS.bottom >=
						FULLSCREEN_MIN_CONTENT_HEIGHT
				);
			};

			const optionsFor = (): OverlayOptions =>
				fullscreen
					? {
							anchor: "top-left",
							width: "100%",
							maxHeight: Math.max(
								1,
								terminalSize().rows -
									FULLSCREEN_MARGINS.top -
									FULLSCREEN_MARGINS.bottom,
							),
							margin: FULLSCREEN_MARGINS,
						}
					: {
							width: 96,
							minWidth: 64,
							margin: { top: 1, left: 1, right: 1 },
							anchor: "top-right",
						};
			const rePresent = () => {
				currentHandle?.hide();
				currentHandle = tui.showOverlay(component, optionsFor());
			};

			const invalidate = () => {
				cachedWidth = -1;
				cachedLines = [];
			};
			// Coalesce event-driven redraws: one streaming turn emits many deltas per second,
			// and each redraw relayouts the whole transcript.
			let renderTimer: NodeJS.Timeout | undefined;
			const scheduleRender = () => {
				if (renderTimer) return;
				renderTimer = setTimeout(() => {
					renderTimer = undefined;
					tui.requestRender();
				}, 50);
				renderTimer.unref?.();
			};
			// Every agent is watched so the list rows stay live while any view is open. The set is
			// not fixed at open time: the parent can start or drop subagents meanwhile.
			const subscriptions = new Map<Subagent, () => void>();
			const watchAgent = (agent: Subagent) => {
				if (subscriptions.has(agent)) return;
				subscriptions.set(
					agent,
					agent.subscribe(() => {
						invalidate();
						scheduleRender();
					}),
				);
			};
			const watchAll = () => {
				for (const agent of subagents) watchAgent(agent);
				for (const [agent, unsubscribe] of subscriptions) {
					if (subagents.includes(agent)) continue;
					unsubscribe();
					subscriptions.delete(agent);
				}
			};
			watchAll();

			// Undefined only while the list is empty, which keeps the overlay on the list view.
			const current = (): Subagent | undefined =>
				rowAt(Math.min(index, subagents.length - 1));

			// The selection belongs to an agent, not to a row: a new subagent shifts every row down,
			// because rows count backwards from the newest entry.
			let anchor: Subagent | undefined = rowAt(index);
			const select = (row: number) => {
				index = row;
				anchor = rowAt(row);
			};
			const stopWatchingList = options.onListChange?.(() => {
				watchAll();
				const at = anchor ? subagents.indexOf(anchor) : -1;
				const last = subagents.length - 1;
				if (at >= 0) select(rowOf(at));
				else select(Math.max(0, Math.min(index, last)));
				invalidate();
				scheduleRender();
			});
			const textLines = () => {
				const s = current();
				if (!s) return [];
				const all = [...s.lines];
				if (s.partial.trim()) all.push(s.partial);
				// One entry per stored chunk, but a chunk can hold several physical rows (and a row
				// can hold a control sequence): flatten it so each entry is exactly one box row.
				const rows = all.flatMap(safeLines);
				return rows.length ? rows : ["(waiting for output…)"];
			};

			const scrollBy = (delta: number) => {
				scrollTop = Math.max(0, Math.min(layout.max, scrollTop + delta));
				follow = scrollTop >= layout.max;
				invalidate();
				tui.requestRender();
			};

			const listScrollBy = (delta: number) => {
				select(Math.max(0, Math.min(subagents.length - 1, index + delta)));
				invalidate();
				tui.requestRender();
			};

			const setMode = (next: "list" | "detail") => {
				mode = next;
				scrollTop = 0;
				follow = true;
				invalidate();
				tui.requestRender();
			};

			/**
			 * Toggle wrap/truncate for the transcript. Keeps the cursor on the same logical
			 * line by remapping the display-line scroll position to that line.
			 */
			const toggleWrap = () => {
				const lines = textLines();
				if (follow) {
					wrap = !wrap;
					invalidate();
					tui.requestRender();
					return;
				}
				const counts = (wrapMode: boolean) =>
					lines.map((line) =>
						wrapMode
							? Math.max(1, wrapTextWithAnsi(line, lastContentWidth).length)
							: 1,
					);
				let logical = 0;
				let acc = 0;
				const prev = counts(wrap);
				while (
					logical + 1 < prev.length &&
					acc + prev[logical] - 1 < scrollTop
				) {
					acc += prev[logical];
					logical += 1;
				}
				wrap = !wrap;
				const next = counts(wrap);
				let top = 0;
				for (let i = 0; i < logical; i++) top += next[i];
				scrollTop = top;
				invalidate();
				tui.requestRender();
			};

			const closeWith = (action: ViewerAction) => {
				currentHandle?.hide();
				currentHandle = null;
				done({ action, index: Math.max(0, rowOf(index)) });
			};

			/**
			 * Contextual actions for one agent, shared by the list and the detail footers so both
			 * show what the keys do there: `d` stops a live turn and deletes once it is over, `D`
			 * kills only while the turn runs, and `a` stops every running agent.
			 */
			const actionsFor = (agent: Subagent): string => {
				const status = agent.status;
				const anyRunning = subagents.some(
					(entry) => entry.status === "running",
				);
				return [
					status === "running"
						? "s send"
						: status === "done" || status === "stopped"
							? "s follow-up"
							: "",
					status === "running"
						? agent.stopPending
							? "stopping…"
							: "d stop"
						: "",
					status === "running" ? "D kill" : "",
					isDeletable(status) ? "d delete" : "",
					anyRunning ? "a stop all" : "",
				]
					.filter(Boolean)
					.join(" · ");
			};

			const flash = (message: string) => {
				notice = message;
				invalidate();
				tui.requestRender();
			};

			/**
			 * `d`: delete a done/stopped/killed entry, stop a running one, and explain why an
			 * errored entry (nothing to stop, nothing to delete) stays put.
			 */
			const stopOrDelete = () => {
				const agent = current();
				if (!agent) return;
				if (isDeletable(agent.status)) closeWith("delete");
				else if (agent.status !== "running")
					flash(
						`${agent.id} is ${agent.status}; only done, stopped or killed entries can be deleted.`,
					);
				else if (agent.stopPending) flash(`${agent.id} is already stopping.`);
				else void agent.stop();
			};

			/** `D`: terminate the process, which only makes sense while the turn runs. */
			const killSelected = () => {
				const agent = current();
				if (!agent) return;
				if (agent.status === "running") void agent.kill();
				else flash(`${agent.id} is ${agent.status}; d deletes it.`);
			};

			const stopAll = () => {
				for (const agent of subagents)
					if (agent.status === "running" && !agent.stopPending)
						void agent.stop();
			};

			component = {
				render: (width: number) => {
					if (cachedWidth === width) return cachedLines;
					// A terminal that shrank below the fullscreen minimum drops back to the window.
					if (fullscreen && !canFullscreen()) {
						fullscreen = false;
						rePresent();
					}
					// A list that emptied itself (the last entry was deleted) falls back to the list view.
					if (mode === "detail" && !current()) {
						mode = "list";
						cachedWidth = -1;
					}
					const contentWidth = Math.max(1, width - 2);
					lastContentWidth = contentWidth;
					const inner = Math.max(1, contentWidth - 1);

					if (mode === "list") {
						const empty = subagents.length === 0;
						const selected = current();
						// The list footer is contextual too, so a finished row shows its delete key.
						const help = !selected
							? "f fullscreen · q/x close"
							: [
									"↑/↓ select",
									"→ open",
									actionsFor(selected),
									"f fullscreen",
									"q/x close",
								]
									.filter(Boolean)
									.join(" · ");
						const footerLines = wrapTextWithAnsi(theme.fg("dim", help), inner);
						const termRows = terminalSize().rows || 24;
						const budget = Math.max(
							3,
							fullscreen
								? termRows -
										FULLSCREEN_MARGINS.top -
										FULLSCREEN_MARGINS.bottom -
										(5 + footerLines.length + (notice ? 1 : 0))
								: LIST_VISIBLE_ROWS,
						);
						listHeight = budget;
						const maxTop = Math.max(0, subagents.length - listHeight);
						listTop = Math.max(0, Math.min(listTop, maxTop));
						if (index < listTop) listTop = index;
						else if (index >= listTop + listHeight)
							listTop = index - listHeight + 1;

						const running = subagents.filter(
							(agent) => agent.status === "running",
						).length;
						const header = empty
							? undefined
							: boxLine(
									" " +
										truncateToWidth(
											theme.fg(
												"dim",
												`${subagents.length} subagent${subagents.length === 1 ? "" : "s"} · ${running} running`,
											),
											inner,
											ELLIPSIS,
										),
									contentWidth,
									theme,
								);

						const body: string[] = [];
						if (empty)
							body.push(
								boxLine(
									` ${truncateToWidth(theme.fg("dim", "No subagents in this session yet."), inner, ELLIPSIS)}`,
									contentWidth,
									theme,
								),
							);
						for (
							let i = listTop;
							i < Math.min(subagents.length, listTop + listHeight);
							i++
						) {
							const agent = rowAt(i);
							if (!agent) break;
							const selected = i === index;
							const plain = (text: string) =>
								selected ? text : theme.fg("dim", text);
							const parts: string[] = [
								plain(agent.id),
								theme.fg(
									STATUS_COLOR[agent.status],
									`${STATUS_ICON[agent.status]} ${agent.status}`,
								),
								plain(sanitizeTerminalText(agent.label)),
							];
							const duration =
								agent.status === "running"
									? Date.now() - agent.startedAt
									: agent.durationMs;
							if (duration > 0)
								parts.push(theme.fg("dim", formatDuration(duration)));
							const badge = tokenBadge(agent.tokens);
							if (badge) parts.push(theme.fg("dim", badge));
							// The model is the longest, least useful field: leave it last so
							// truncation eats it instead of the duration and token count.
							if (agent.model)
								parts.push(theme.fg("dim", sanitizeTerminalText(agent.model)));
							const line = truncateToWidth(
								`${selected ? "›" : " "} ${parts.join(" · ")}`,
								inner,
								ELLIPSIS,
							);
							body.push(boxLine(line, contentWidth, theme));
						}
						if (notice)
							body.push(
								boxLine(
									` ${truncateToWidth(theme.fg("warning", sanitizeTerminalText(notice)), inner, ELLIPSIS)}`,
									contentWidth,
									theme,
								),
							);

						cachedWidth = width;
						cachedLines = [
							boxBorder(width, theme, "top"),
							// The gap is the header's: with no agents there is no header to separate,
							// so the empty message sits right under the top border.
							...(header ? [header, boxLine("", contentWidth, theme)] : []),
							...body,
							boxLine("", contentWidth, theme),
							...footerLines.map((line) =>
								boxLine(` ${line}`, contentWidth, theme),
							),
							boxBorder(width, theme, "bottom"),
						];
						return cachedLines;
					}

					const s = current();
					if (!s) return cachedLines;
					const actions = actionsFor(s);
					const display = textLines().flatMap((line) => {
						if (!wrap) return [line];
						const rows = wrapTextWithAnsi(line, inner);
						return rows.length ? rows : [""];
					});
					const footerTextFor = (p: { top: number; height: number }) =>
						[
							"← back",
							"↑↓/PgUp/PgDn scroll",
							wrap ? "w truncate" : "w wrap",
							"f fullscreen",
							actions,
							"q/x close",
							`${p.top + 1}-${p.top + p.height}/${display.length}`,
						]
							.filter(Boolean)
							.join(" · ");
					const positionOf = (footerCount: number) => {
						const rows = tui.terminal?.rows ?? 24;
						// Borders, header, two gaps, footer; +1 when a notice row is appended.
						const reserved = 5 + footerCount + (notice ? 1 : 0);
						const budget = fullscreen
							? rows -
								FULLSCREEN_MARGINS.top -
								FULLSCREEN_MARGINS.bottom -
								reserved
							: Math.min(Math.floor(rows * 0.85) - reserved, 40);
						const height = Math.min(
							Math.max(3, display.length),
							Math.max(3, budget),
						);
						const max = Math.max(0, display.length - height);
						if (follow) scrollTop = max;
						const top = Math.max(0, Math.min(scrollTop, max));
						return { height, top };
					};
					const first = positionOf(1);
					let footerLines = wrapTextWithAnsi(
						theme.fg("dim", footerTextFor(first)),
						inner,
					);
					const pos =
						footerLines.length > 1 ? positionOf(footerLines.length) : first;
					if (pos !== first)
						footerLines = wrapTextWithAnsi(
							theme.fg("dim", footerTextFor(pos)),
							inner,
						);

					const max = Math.max(0, display.length - pos.height);
					layout = { start: pos.top, end: pos.top + pos.height, max };

					const body = display
						.slice(pos.top, pos.top + pos.height)
						.map((line) =>
							// With wrap on, rows come from wrapTextWithAnsi and must fit as-is: never
							// truncate there. Only the truncate mode clips to one row at the border.
							boxLine(
								` ${wrap ? line : truncateToWidth(line, inner, ELLIPSIS)}`,
								contentWidth,
								theme,
							),
						);
					while (body.length < pos.height)
						body.push(boxLine("", contentWidth, theme));
					if (notice)
						body.push(
							boxLine(
								` ${truncateToWidth(theme.fg("warning", sanitizeTerminalText(notice)), inner, ELLIPSIS)}`,
								contentWidth,
								theme,
							),
						);

					const header = boxLine(
						` ${truncateToWidth(headerLine(s, theme), inner, ELLIPSIS)}`,
						contentWidth,
						theme,
					);

					cachedWidth = width;
					cachedLines = [
						boxBorder(width, theme, "top"),
						header,
						boxLine("", contentWidth, theme),
						...body,
						boxLine("", contentWidth, theme),
						...footerLines.map((line) =>
							boxLine(` ${line}`, contentWidth, theme),
						),
						boxBorder(width, theme, "bottom"),
					];
					return cachedLines;
				},
				handleInput: (data: string) => {
					notice = undefined;
					if (data === "q" || data === "x" || matchesKey(data, Key.escape)) {
						closeWith("close");
					} else if (data === "f" || data === "F") {
						if (!fullscreen && !canFullscreen()) {
							const minCols =
								FULLSCREEN_MARGINS.left +
								FULLSCREEN_MARGINS.right +
								FULLSCREEN_MIN_CONTENT_WIDTH;
							const minRows =
								FULLSCREEN_MARGINS.top +
								FULLSCREEN_MARGINS.bottom +
								FULLSCREEN_MIN_CONTENT_HEIGHT;
							notice = `Terminal too small for fullscreen (need at least ${minCols}x${minRows}).`;
							invalidate();
							tui.requestRender();
						} else {
							fullscreen = !fullscreen;
							rePresent();
						}
					} else if (mode === "list") {
						if (matchesKey(data, Key.up)) {
							listScrollBy(-1);
						} else if (matchesKey(data, Key.down)) {
							listScrollBy(1);
						} else if (matchesKey(data, Key.pageUp)) {
							listScrollBy(-listHeight);
						} else if (matchesKey(data, Key.pageDown)) {
							listScrollBy(listHeight);
						} else if (
							matchesKey(data, "return") ||
							matchesKey(data, Key.right)
						) {
							if (subagents.length > 0) setMode("detail");
						} else if (data === "d") {
							stopOrDelete();
						} else if (data === "D") {
							killSelected();
						} else if (data === "s") {
							closeWith("send");
						} else if (data === "a") {
							stopAll();
						}
					} else {
						if (matchesKey(data, Key.left)) {
							setMode("list");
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
						} else if (data === "w" || data === "W") {
							toggleWrap();
						} else if (data === "d") {
							stopOrDelete();
						} else if (data === "D") {
							killSelected();
						} else if (data === "s") {
							closeWith("send");
						} else if (data === "a") {
							stopAll();
						}
					}
				},
				invalidate,
				dispose: () => {
					if (renderTimer) clearTimeout(renderTimer);
					renderTimer = undefined;
					stopWatchingList?.();
					for (const unsubscribe of subscriptions.values()) unsubscribe();
					subscriptions.clear();
				},
			};
			return component;
		},
		{
			overlay: true,
			overlayOptions: {
				width: 96,
				minWidth: 64,
				margin: { top: 1, left: 1, right: 1 },
				anchor: "top-right",
			},
			onHandle: (handle) => {
				currentHandle = handle;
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
function boxBorder(
	width: number,
	theme: Theme,
	corner: "top" | "bottom",
): string {
	const left = corner === "top" ? "╭" : "╰";
	const right = corner === "top" ? "╮" : "╯";
	return theme.fg(
		"borderAccent",
		`${left}${"─".repeat(Math.max(0, width - 2))}${right}`,
	);
}

/** Compact token count for rows and headers: `↕116k`, or nothing when unused. */
function tokenBadge(tokens: number): string {
	if (tokens <= 0) return "";
	return `↕${tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens)}`;
}

function headerLine(subagent: Subagent, theme: Theme): string {
	const color = STATUS_COLOR[subagent.status];
	const parts = [
		theme.fg("dim", subagent.id),
		theme.fg(color, `${STATUS_ICON[subagent.status]} ${subagent.status}`),
		sanitizeTerminalText(subagent.label),
	];
	const duration =
		subagent.status === "running"
			? Date.now() - subagent.startedAt
			: subagent.durationMs;
	if (duration > 0) parts.push(theme.fg("dim", formatDuration(duration)));
	const badge = tokenBadge(subagent.tokens);
	if (badge) parts.push(theme.fg("dim", badge));
	// Model last, like the list rows, so it is the field truncation drops.
	if (subagent.model)
		parts.push(theme.fg("dim", sanitizeTerminalText(subagent.model)));
	return parts.join(theme.fg("dim", " · "));
}

function plainTranscript(subagent: Subagent): string {
	const lines = [
		headerPlain(subagent),
		"",
		...subagent.lines.flatMap(safeLines),
	];
	if (subagent.partial.trim()) lines.push(...safeLines(subagent.partial));
	return lines.map((line) => oneLine(line, 160)).join("\n");
}

function headerPlain(subagent: Subagent): string {
	const duration =
		subagent.status === "running"
			? Date.now() - subagent.startedAt
			: subagent.durationMs;
	// Same field order as the overlay header, minus the icon, the colour and the token badge.
	const bits = [subagent.id, subagent.status, subagent.label];
	if (duration > 0) bits.push(formatDuration(duration));
	if (subagent.model) bits.push(subagent.model);
	if (subagent.sessionFile) bits.push(subagent.sessionFile);
	return sanitizeTerminalText(bits.join(" · "));
}
