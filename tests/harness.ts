/** Fake Pi TUI, theme and context, so the overlay renders headlessly in tests. */
import type { Subagent, SubagentStatus } from "../src/subagent.ts";
import { openSubagentViewer, type ViewerResult } from "../src/viewer.ts";

// Built from the code point so the source stays free of control characters.
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** What the component needs: render, keys, and the dispose hook of the real overlay. */
export interface TestComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	dispose(): void;
}

/** Drop SGR sequences so assertions compare plain text. */
export function plain(text: string): string {
	return text.replace(ANSI_SGR, "");
}

/** Text of a box row between its two borders, trailing padding removed. */
export function content(row: string): string {
	return plain(row).slice(1, -1).trimEnd();
}

export function isBlankRow(row: string): boolean {
	return content(row) === "";
}

export interface FakeSubagentOptions {
	id: string;
	label?: string;
	status?: SubagentStatus;
	model?: string;
	tokens?: number;
	lines?: string[];
	partial?: string;
	onAbort?: () => void;
}

/** An object satisfying the parts of `Subagent` the viewer reads. */
export function fakeSubagent(options: FakeSubagentOptions): Subagent {
	const status = options.status ?? "running";
	return {
		id: options.id,
		label: options.label ?? options.id,
		status,
		model: options.model ?? "",
		tokens: options.tokens ?? 0,
		startedAt: Date.now() - 5_000,
		durationMs: status === "running" ? 0 : 5_000,
		lines: [...(options.lines ?? [])],
		partial: options.partial ?? "",
		subscribe: () => () => {},
		abort: async () => options.onAbort?.(),
	} as unknown as Subagent;
}

export interface Overlay {
	component: TestComponent;
	/** Action the overlay resolved with, once one of its keys closed it. */
	readonly result: ViewerResult | undefined;
	readonly renders: number;
	/** Options handed to `tui.showOverlay`, one entry per (re)presentation. */
	readonly overlayOptions: unknown[];
}

/** Open the real overlay against a fake TUI and hand back its component. */
export async function openOverlay(
	subagents: Subagent[],
	initialIndex = 0,
	options: { rows?: number } = {},
): Promise<Overlay> {
	const state = {
		result: undefined as ViewerResult | undefined,
		renders: 0,
		overlayOptions: [] as unknown[],
	};
	const tui = {
		terminal: { rows: options.rows ?? 24 },
		requestRender: () => {
			state.renders += 1;
		},
		showOverlay: (_component: unknown, overlayOptions: unknown) => {
			state.overlayOptions.push(overlayOptions);
			return { hide: () => {} };
		},
	};
	// A plain theme: fg() returns the text unchanged, so rows stay comparable.
	const theme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
	};
	const ctx = {
		mode: "tui",
		ui: {
			custom: (factory: (...args: unknown[]) => unknown) =>
				factory(tui, theme, {}, (value: ViewerResult) => {
					state.result = value;
				}),
			notify: () => {},
		},
	};
	const component = (await openSubagentViewer(
		ctx as never,
		subagents,
		initialIndex,
	)) as unknown as TestComponent;
	return {
		component,
		get result() {
			return state.result;
		},
		get renders() {
			return state.renders;
		},
		get overlayOptions() {
			return state.overlayOptions;
		},
	};
}

/** Rendered rows of an overlay, ANSI stripped. */
export function renderRows(component: TestComponent, width = 72): string[] {
	return component.render(width).map(plain);
}

/** First row of the footer block: every view starts it with one of these hints. */
export function footerStart(rows: string[]): number {
	const index = rows.findIndex((row) =>
		/(← back|↑\/↓ select|q\/x close)/.test(content(row)),
	);
	return index < 0 ? rows.length : index;
}

/** Body rows between the header gap and the gap that precedes the footer. */
export function bodyRows(rows: string[]): string[] {
	return rows.slice(3, footerStart(rows) - 1).map(content);
}

export interface Notice {
	message: string;
	level: string;
}

/** Non-TUI path: no component, just the notification and the resolved action. */
export async function openHeadless(
	subagents: Subagent[],
	initialIndex = 0,
	mode = "rpc",
): Promise<{ result: ViewerResult; notices: Notice[] }> {
	const notices: Notice[] = [];
	const ctx = {
		mode,
		ui: {
			notify: (message: string, level: string) => {
				notices.push({ message, level });
			},
			custom: () => {
				throw new Error("custom UI is not available in a headless mode");
			},
		},
	};
	const result = (await openSubagentViewer(
		ctx as never,
		subagents,
		initialIndex,
	)) as ViewerResult;
	return { result, notices };
}

/**
 * Run `test` with a fake terminal size, because fullscreen support is gated on it.
 * Restores the real (absent) getters afterwards.
 */
export function withTerminalSize<T>(
	cols: number,
	rows: number,
	test: () => T,
): T {
	const target = process.stdout as unknown as Record<string, unknown>;
	const saved = {
		columns: Object.getOwnPropertyDescriptor(target, "columns"),
		rows: Object.getOwnPropertyDescriptor(target, "rows"),
	};
	const define = (key: "columns" | "rows", value: number) => {
		Object.defineProperty(target, key, {
			value,
			configurable: true,
			writable: true,
		});
	};
	define("columns", cols);
	define("rows", rows);
	try {
		return test();
	} finally {
		for (const key of ["columns", "rows"] as const) {
			const descriptor = saved[key];
			if (descriptor) Object.defineProperty(target, key, descriptor);
			else Reflect.deleteProperty(target, key);
		}
	}
}
