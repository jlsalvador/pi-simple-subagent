/** Fake Pi TUI, theme and context, so the overlay renders headlessly in tests. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
	Subagent,
	SubagentClient,
	SubagentStatus,
} from "../src/subagent.ts";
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
	onStop?: () => void;
	onKill?: () => void;
	/** Defaults to `waiting`, the phase a fresh turn starts in. */
	phase?: "streaming" | "tool" | "waiting";
	/** Overrides the 5s-ago start time, so a test can pin the marquee tick. */
	ageMs?: number;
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
		startedAt: Date.now() - (options.ageMs ?? 5_000),
		phase: options.phase ?? "waiting",
		durationMs: status === "running" ? 0 : 5_000,
		lines: [...(options.lines ?? [])],
		partial: options.partial ?? "",
		subscribe: () => () => {},
		stop: async () => options.onStop?.(),
		kill: async () => options.onKill?.(),
	} as unknown as Subagent;
}

export interface Overlay {
	component: TestComponent;
	/** Action the overlay resolved with, once one of its keys closed it. */
	readonly result: ViewerResult | undefined;
	readonly renders: number;
	/** Options handed to `tui.showOverlay`, one entry per (re)presentation. */
	readonly overlayOptions: unknown[];
	/** Fire the list subscription, as the extension does when an agent is added or dropped. */
	readonly listChanged: () => void;
	/** How many list subscriptions the overlay still holds (dispose must leave zero). */
	readonly listWatchers: number;
}

/**
 * Fake TUI and theme for the overlay: `fg` returns the text unchanged, so rendered rows stay
 * comparable, and every redraw/overlay call is reported to the caller.
 */
export function fakeTui(
	options: { rows?: number; columns?: number } = {},
	onRender: () => void = () => {},
	onOverlay: (overlayOptions: unknown) => void = () => {},
) {
	return {
		tui: {
			terminal: {
				rows: options.rows ?? 24,
				columns: options.columns ?? 120,
			},
			requestRender: () => onRender(),
			showOverlay: (_component: unknown, overlayOptions: unknown) => {
				onOverlay(overlayOptions);
				return { hide: () => {} };
			},
		},
		theme: {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
		},
	};
}

/** Open the real overlay against a fake TUI and hand back its component. */
export async function openOverlay(
	subagents: Subagent[],
	initialIndex = 0,
	options: { rows?: number; columns?: number } = {},
): Promise<Overlay> {
	const state = {
		result: undefined as ViewerResult | undefined,
		renders: 0,
		overlayOptions: [] as unknown[],
	};
	const { tui, theme } = fakeTui(
		options,
		() => {
			state.renders += 1;
		},
		(overlayOptions) => state.overlayOptions.push(overlayOptions),
	);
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
	// Stands in for the extension's list subscription: the test controls when it fires.
	const listListeners = new Set<() => void>();
	const component = (await openSubagentViewer(
		ctx as never,
		subagents,
		initialIndex,
		{
			onListChange: (listener) => {
				listListeners.add(listener);
				return () => listListeners.delete(listener);
			},
		},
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
		listChanged: () => {
			for (const listener of listListeners) listener();
		},
		get listWatchers() {
			return listListeners.size;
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

const tempSessions: string[] = [];

function tempSessionFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-session-"));
	tempSessions.push(dir);
	return join(dir, "session.jsonl");
}

/** Remove every throwaway session directory a FakeRpcClient created. */
export function cleanupTempSessions(): void {
	for (const dir of tempSessions.splice(0))
		rmSync(dir, { recursive: true, force: true });
}

/** A stand-in for RpcClient: records calls and lets a test drive the event stream. */
export class FakeRpcClient implements SubagentClient {
	promptResult: unknown = "started";
	promptError: Error | undefined;
	startError: Error | undefined;
	steerCalls: string[] = [];
	abortCalls = 0;
	/** Socket-free temp session, so the result file is written inside a throwaway directory. */
	sessionFile: string | undefined = tempSessionFile();
	exitHandler:
		| ((code: number | null, signal: string | null) => void)
		| undefined;
	private listener: (event: JsonAgentSessionEvent) => void = () => {};

	onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void {
		this.listener = listener;
		return () => {
			this.listener = () => {};
		};
	}
	async start(): Promise<void> {
		if (this.startError) throw this.startError;
	}
	async stop(): Promise<void> {}
	async prompt(): Promise<unknown> {
		if (this.promptError) throw this.promptError;
		return this.promptResult;
	}
	async steer(text: string): Promise<unknown> {
		this.steerCalls.push(text);
		return "queued";
	}
	async abort(): Promise<unknown> {
		this.abortCalls += 1;
		return undefined;
	}
	async getState(): Promise<{
		sessionFile?: string;
		model?: { provider: string; id: string };
	}> {
		return {
			sessionFile: this.sessionFile,
			model: { provider: "prov", id: "model" },
		};
	}
	getStderr(): string {
		return "";
	}
	process = {
		once: (
			_event: "exit",
			listener: (code: number | null, signal: string | null) => void,
		) => {
			this.exitHandler = listener;
			return this;
		},
	};

	emit(event: unknown): void {
		this.listener(event as JsonAgentSessionEvent);
	}
	assistantMessage(
		text: string,
		totalTokens: number,
		extra: {
			provider?: string;
			model?: string;
			usage?: Record<string, unknown>;
		} = {},
	): void {
		this.emit({
			type: "message_end",
			message: {
				role: "assistant",
				provider: extra.provider ?? "prov",
				model: extra.model ?? "model",
				content: text,
				usage: { totalTokens, ...extra.usage },
			},
		});
	}
	settle(aborted = false): void {
		this.emit({ type: "agent_settled", aborted });
	}
	exit(code: number | null, signal: string | null = null): void {
		this.exitHandler?.(code, signal);
	}
}
