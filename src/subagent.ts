/**
 * One subagent = one `pi --mode rpc` child process driven through RpcClient.
 *
 * Everything the parent needs to inspect a subagent comes from that RPC channel:
 * session events (streamed transcript), `getState()` (model, session file) and
 * commands (stop, steer, prompt).
 */

import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type JsonAgentSessionEvent,
	RpcClient,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";

/** Keep at most this many subagents alive for inspection. */
export const MAX_SUBAGENTS = 20;
/** Default admission cap: how many subagents may run at once (config can raise it). */
export const MAX_RUNNING_SUBAGENTS = 8;
/** Transcript lines kept per subagent; the oldest are dropped past this. */
export const MAX_TRANSCRIPT_LINES = 4_000;
/** How long to wait for `agent_settled` after a stop before forcing the status. */
export const STOP_FALLBACK_MS = 5_000;

export type SubagentStatus =
	"running" | "done" | "stopped" | "killed" | "error";

/**
 * What a running child is doing right now, for the list's activity column: streaming text,
 * running a tool, or waiting for the LLM to answer.
 */
export type SubagentPhase = "streaming" | "tool" | "waiting";

/** Extension UI request as emitted by Pi in RPC mode (not in JsonAgentSessionEvent). */
interface UiRequest {
	id: string;
	method: string;
	title?: string;
}

export interface SpawnOptions {
	prompt: string;
	label?: string;
	cwd?: string;
	/**
	 * Full model reference `provider/model`. The tool sets it to the session model (or an
	 * explicit override). When undefined the child resolves its own default.
	 */
	model?: string;
	/** Override the session directory (default: <agent dir>/subagent-sessions). */
	sessionDir?: string;
	/** Deliver a notification to the parent when the turn settles (default: true). */
	notifyOnCompletion?: boolean;
	/** That notification should start a parent turn (default: true). */
	triggerOnCompletion?: boolean;
}

/** The slice of `RpcClient` this class drives, narrow enough to fake in tests. */
export interface SubagentClient {
	onEvent(listener: (event: JsonAgentSessionEvent) => void): () => void;
	start(): Promise<void>;
	stop(): Promise<void>;
	prompt(text: string): Promise<unknown>;
	steer(text: string): Promise<unknown>;
	abort(): Promise<unknown>;
	getState(): Promise<{
		sessionFile?: string;
		model?: { provider: string; id: string };
	}>;
	getStderr(): string;
	process?: {
		once(
			event: "exit",
			listener: (code: number | null, signal: string | null) => void,
		): unknown;
	};
}

/** Client factory and timing overrides; tests inject them, the extension does not. */
export interface SubagentDeps {
	createClient?: (options: {
		cliPath: string;
		cwd?: string;
		args: string[];
		env: Record<string, string>;
	}) => SubagentClient;
	/** Override for STOP_FALLBACK_MS. */
	stopFallbackMs?: number;
	/** Override for MAX_TRANSCRIPT_LINES. */
	maxTranscriptLines?: number;
	/**
	 * Called once per assistant message with the child's usage, so the host can account it
	 * (`pi.appendUsage`): the parent's footer cost then includes what the subagent spent.
	 */
	onUsage?: (record: UsageRecord) => void;
}

function defaultClient(options: {
	cliPath: string;
	cwd?: string;
	args: string[];
	env: Record<string, string>;
}): SubagentClient {
	return new RpcClient(options) as unknown as SubagentClient;
}

let nextId = 1;

export class Subagent {
	readonly id = `sa-${nextId++}`;
	readonly label: string;
	readonly prompt: string;
	readonly startedAt = Date.now();

	status: SubagentStatus = "running";
	/** A stop is in flight: the turn still runs, but asking again is pointless (the UI hides it). */
	stopPending = false;
	/** Final answer of the current turn; cleared when a new turn starts. */
	result = "";
	error?: string;
	model = "";
	tokens = 0;
	sessionFile?: string;
	/**
	 * The final answer written next to the child's session file, so the parent can read it
	 * whole instead of receiving a truncated copy in the notification.
	 */
	resultFile?: string;
	durationMs = 0;
	readonly notifyOnCompletion: boolean;
	readonly triggerOnCompletion: boolean;

	/** Finished transcript lines plus the line currently streaming. */
	readonly lines: string[] = [];
	partial = "";
	/** What a running child is doing right now, for the list's activity column. */
	phase: SubagentPhase = "waiting";

	/** Row index of every tool call still waiting for its `tool_execution_end`. */
	private pendingTools = new Map<string, number>();
	private client: SubagentClient | null = null;
	private unsubscribe: () => void = () => {};
	private readonly listeners = new Set<() => void>();
	/** Turn counter: a stop's fallback timer must not close a later turn. */
	private turn = 0;
	/** Set by dispose(), so the child's exit is expected and not reported as a failure. */
	private stopping = false;

	constructor(
		private readonly options: SpawnOptions,
		private readonly deps: SubagentDeps = {},
	) {
		const label = options.label?.trim();
		this.label = label ? oneLine(label, 60) : firstWords(options.prompt);
		this.prompt = options.prompt;
		this.notifyOnCompletion = options.notifyOnCompletion ?? true;
		this.triggerOnCompletion = options.triggerOnCompletion ?? true;
	}

	async start(): Promise<void> {
		// A single `--model provider/model` reference. The child keeps its extensions
		// (custom/built-in providers such as llama.cpp need them) — no `--no-extensions`.
		const modelRef =
			this.options.model?.trim() || process.env.PI_SUBAGENT_MODEL?.trim();
		const args: string[] = [
			"--session-dir",
			this.options.sessionDir ?? defaultSessionDir(),
		];
		if (modelRef) args.push("--model", modelRef);

		const createClient = this.deps.createClient ?? defaultClient;
		const client = createClient({
			cliPath: resolveCliPath(),
			cwd: this.options.cwd,
			args,
			// Mark the child so our extension (discovered in the same agent dir) turns itself
			// off: no subagent-of-subagent recursion.
			env: { PI_SUBAGENT_CHILD: "1" },
		});
		this.client = client;
		this.unsubscribe = client.onEvent((event) => this.handleEvent(event));
		await client.start();
		// A child that dies mid-turn never sends agent_settled: fail instead of hanging
		// until the caller's timeout.
		client.process?.once("exit", (code, signal) =>
			this.handleChildExit(code, signal),
		);

		const state = await client.getState().catch(() => undefined);
		if (state) {
			this.sessionFile = state.sessionFile;
			if (state.model) this.model = `${state.model.provider}/${state.model.id}`;
		}

		this.push(promptEntry(this.prompt));
		const disposition = await client.prompt(this.prompt);
		// An extension consumed the prompt: no run started, nothing to wait for.
		if (disposition === "handled") this.settle("done");
		this.changed();
	}

	/** Stop the running turn. The process stays alive so it can still be inspected. */
	async stop(): Promise<void> {
		if (this.status !== "running" || this.stopPending || !this.client) return;
		this.stopPending = true;
		const turn = this.turn;
		this.push("(stop requested)");
		await this.client.abort().catch(() => undefined);
		// If the RPC channel never reports agent_settled, settle anyway — unless a
		// follow-up turn started in the meantime, which this timer must not close.
		const delay = this.deps.stopFallbackMs ?? STOP_FALLBACK_MS;
		setTimeout(() => {
			if (this.turn !== turn) return;
			this.settle("stopped");
		}, delay).unref?.();
	}

	/** Steer the running turn, or start a follow-up turn when idle. */
	async send(text: string): Promise<void> {
		const client = this.client;
		if (!client) throw new Error("subagent is not running");
		this.push(promptEntry(text));
		if (this.status === "running") {
			try {
				await client.steer(text);
			} finally {
				this.changed();
			}
			return;
		}

		const before = {
			status: this.status,
			error: this.error,
			result: this.result,
			resultFile: this.resultFile,
		};
		this.turn += 1;
		this.status = "running";
		this.stopPending = false;
		this.phase = "waiting";
		this.error = undefined;
		// The turn owns its answer: a previous one must never pass for what it produced.
		this.result = "";
		this.resultFile = undefined;
		try {
			const disposition = await client.prompt(text);
			// An extension consumed the prompt: no turn started, nothing to wait for.
			if (disposition === "handled") this.settle("done");
		} catch (error) {
			// Do not leave a phantom running turn behind when the prompt was rejected.
			this.status = before.status;
			this.error = before.error;
			// No turn started, so the answer it never replaced is still the entry's answer.
			this.result = before.result;
			this.resultFile = before.resultFile;
			this.push(
				`✗ ${flatLine(error instanceof Error ? error.message : String(error))}`,
			);
			throw error;
		} finally {
			this.changed();
		}
	}

	/**
	 * Interrupt whatever the child is doing by terminating its process (stop, by contrast,
	 * aborts the turn and keeps the process alive). The entry stays listed so its transcript is still
	 * inspectable; a turn that was running settles as `killed`.
	 */
	async kill(): Promise<void> {
		if (!this.client) return;
		const wasRunning = this.status === "running";
		this.push("(killed)");
		await this.dispose();
		if (wasRunning) this.settle("killed");
		else this.changed();
	}

	async dispose(): Promise<void> {
		// An expected stop, so the exit listener stays quiet.
		this.stopping = true;
		this.unsubscribe();
		this.unsubscribe = () => {};
		const client = this.client;
		this.client = null;
		await client?.stop().catch(() => undefined);
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private handleEvent(event: JsonAgentSessionEvent): void {
		// Not part of JsonAgentSessionEvent, but RpcClient forwards every non-response record.
		if ((event as { type: string }).type === "extension_ui_request") {
			this.handleUiRequest(event as unknown as UiRequest);
			return;
		}
		switch (event.type) {
			case "message_start":
				if (event.message.role === "assistant") this.flush();
				break;
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta") {
					this.partial += update.delta;
					this.phase = "streaming";
				}
				break;
			}
			case "message_end":
				if (event.message.role === "assistant") {
					const text = textOf(event.message);
					if (text.trim()) this.result = text;
					// Usage is per message, so the turn total is the sum of its messages, and the
					// host records each message's usage (pi.appendUsage) so the parent's footer
					// shows what the subagent spent.
					const message = event.message as {
						provider?: string;
						model?: string;
						usage?: UsageRecord["usage"];
					};
					const usage = message.usage;
					if (usage?.totalTokens) this.tokens += usage.totalTokens;
					if (usage && message.provider && message.model) {
						this.deps.onUsage?.({
							kind: "subagent",
							provider: message.provider,
							model: message.model,
							usage,
							note: `${this.id} ${this.label}`,
						});
					}
					this.phase = "waiting";
					this.flush();
				}
				break;
			case "tool_execution_start": {
				this.flush();
				this.phase = "tool";
				const call =
					`⏺ ${event.toolName} ${flatLine(previewArgs(event.args))}`.trimEnd();
				this.record(call);
				// The end event folds its outcome into this very row, so parallel calls stay
				// attributable: remember where the call line sits.
				this.pendingTools.set(event.toolCallId, this.lines.length - 1);
				break;
			}
			case "tool_execution_end": {
				this.phase = "waiting";
				const icon = event.isError ? "✗" : "✓";
				const took = event.durationMs
					? ` (${(event.durationMs / 1000).toFixed(1)}s)`
					: "";
				const at = this.pendingTools.get(event.toolCallId);
				const row = at === undefined ? undefined : this.lines[at];
				if (at !== undefined && row?.startsWith("⏺")) {
					this.lines[at] = `${icon}${row.slice(1)}${took}`;
					this.pendingTools.delete(event.toolCallId);
				} else {
					// No start row to fold into (evicted, or an end without start): stand alone.
					this.record(`${icon} ${event.toolName}${took}`);
				}
				break;
			}
			case "auto_retry_start":
				this.record(
					`↻ retry ${event.attempt}/${event.maxAttempts}: ${flatLine(event.errorMessage)}`,
				);
				break;
			case "compaction_start":
				this.record("… compacting context");
				break;
			case "agent_settled":
				this.settle(event.aborted ? "stopped" : "done");
				break;
		}
		this.changed();
	}

	/**
	 * Answer RPC extension UI dialogs with a cancel, so an extension-enabled
	 * subagent cannot block forever waiting for a client that nobody sees.
	 */
	private handleUiRequest(request: UiRequest): void {
		if (
			request.method !== "select" &&
			request.method !== "confirm" &&
			request.method !== "input" &&
			request.method !== "editor"
		) {
			return; // Fire-and-forget notifications/status updates.
		}
		const label = request.title ? `: ${flatLine(request.title)}` : "";
		this.lines.push(
			`⚠ subagent asked for UI (${request.method})${label} — cancelled`,
		);
		const stdin = (
			this.client as unknown as {
				process?: { stdin?: { write(data: string): void } };
			}
		)?.process?.stdin;
		const response =
			request.method === "confirm"
				? { type: "extension_ui_response", id: request.id, confirmed: false }
				: { type: "extension_ui_response", id: request.id, cancelled: true };
		try {
			stdin?.write(`${JSON.stringify(response)}\n`);
		} catch {
			// Channel already closed; nothing to answer.
		}
		this.changed();
	}
	private settle(status: Exclude<SubagentStatus, "running">): void {
		if (this.status !== "running") return;
		this.flush();
		this.writeResult();
		this.status = status;
		this.stopPending = false;
		this.durationMs = Date.now() - this.startedAt;
		this.record(
			`■ ${status} in ${(this.durationMs / 1000).toFixed(1)}s${this.tokens ? ` · ${formatTokens(this.tokens)} tok` : ""}`,
		);
		this.changed();
	}

	/**
	 * Persist the final answer as a sibling `.md` of the child's session file. The
	 * notification then carries a path and a length, not a truncated copy: the parent reads
	 * it only when it needs the content. A turn that answers overwrites the file, so it always
	 * holds the latest answer; a turn that produces none writes nothing and reports no file
	 * (the previous one stays on disk, unreferenced). Without a session file (or with a failed
	 * write) the notification falls back to an inline preview.
	 */
	private writeResult(): void {
		const session = this.sessionFile;
		const answer = this.result.trim();
		if (!session || !answer) return;
		const file = `${session.replace(/\.jsonl$/i, "")}.md`;
		try {
			writeFileSync(file, `${answer}\n`, "utf8");
			this.resultFile = file;
		} catch {
			// Keep the inline fallback rather than losing the answer over a failed write.
		}
	}

	/** Mark the subagent as failed before it ever settled (spawn errors, crashes). */
	fail(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		this.error = message;
		const stderr = this.client?.getStderr().trim();
		if (stderr)
			this.record(`✗ ${flatLine(stderr.split("\n").slice(-3).join(" "))}`);
		this.settle("error");
	}

	push(line: string): void {
		this.record(line);
		this.changed();
	}

	/** Append a transcript line, dropping the oldest ones past the cap. */
	private record(line: string): void {
		this.lines.push(line);
		const max = this.deps.maxTranscriptLines ?? MAX_TRANSCRIPT_LINES;
		const overflow = this.lines.length - max;
		if (overflow > 0) {
			this.lines.splice(0, overflow);
			// Row indices shift left: keep pending tool calls pointed at their own rows.
			for (const [callId, at] of this.pendingTools) {
				const shifted = at - overflow;
				if (shifted < 0) this.pendingTools.delete(callId);
				else this.pendingTools.set(callId, shifted);
			}
		}
	}

	/** The child died while a turn was running: fail now instead of waiting for a timeout. */
	private handleChildExit(code: number | null, signal: string | null): void {
		if (this.stopping || this.status !== "running") return;
		const reason = `child exited (code=${code ?? "?"}${signal ? `, signal=${signal}` : ""})`;
		this.fail(new Error(reason));
	}

	private flush(): void {
		const text = this.partial.trimEnd();
		if (text.trim()) this.record(text);
		this.partial = "";
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}
}

function defaultSessionDir(): string {
	if (process.env.PI_SUBAGENT_SESSION_DIR)
		return process.env.PI_SUBAGENT_SESSION_DIR;
	const agentDir =
		process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "subagent-sessions");
}

/**
 * Locate the Pi CLI entry point runnable with `node` (RpcClient spawns it that way).
 * The current process (argv[1]) is the most trustworthy source; the package
 * lookup covers hosts launched from another entry point.
 */
function resolveCliPath(): string {
	const candidates: Array<string | undefined> = [process.env.PI_CLI_PATH];
	const argv1 = process.argv[1];
	if (argv1) candidates.push(argv1);

	// ESM resolution honors the package's "import" export, unlike createRequire().
	try {
		const resolved = (
			import.meta as unknown as { resolve?: (spec: string) => string }
		).resolve?.("@earendil-works/pi-coding-agent");
		if (resolved)
			candidates.push(join(dirname(fileURLToPath(resolved)), "cli.js"));
	} catch {
		// Not resolvable from here; try the next candidate.
	}

	candidates.push(
		packageCliFrom(argv1),
		packageCliFrom(fileURLToPath(import.meta.url)),
	);

	for (const candidate of candidates) {
		if (candidate && existsSync(candidate) && isNodeScript(candidate))
			return candidate;
	}
	throw new Error(
		"Cannot locate the Pi CLI. Set PI_CLI_PATH to <pi-coding-agent>/dist/cli.js",
	);
}

/** Walk up from a file inside the installed package and find its own dist/cli.js. */
function packageCliFrom(file: string | undefined): string | undefined {
	if (!file) return undefined;
	let dir = dirname(file);
	for (let depth = 0; depth < 8; depth++) {
		const manifest = join(dir, "package.json");
		if (existsSync(manifest)) {
			try {
				const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
					name?: string;
				};
				if (pkg.name === "@earendil-works/pi-coding-agent") {
					const cli = join(dir, "dist", "cli.js");
					if (existsSync(cli)) return cli;
				}
			} catch {
				// Unreadable manifest; keep walking.
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

function isNodeScript(path: string): boolean {
	if (path.endsWith(".mjs") || path.endsWith(".js")) return true;
	try {
		const fd = openSync(path, "r");
		const head = Buffer.alloc(160);
		const read = readSync(fd, head, 0, head.length, 0);
		closeSync(fd);
		return head.subarray(0, read).toString("utf8").includes("node");
	} catch {
		return false;
	}
}

export function textOf(message: { content?: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: string }).type === "text"
		) {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function previewArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const record = args as Record<string, unknown>;
	const key = [
		"command",
		"path",
		"pattern",
		"query",
		"url",
		"description",
		"prompt",
	].find((name) => typeof record[name] === "string");
	if (key) return `${key}=${String(record[key])}`;
	return JSON.stringify(args);
}

export function firstWords(text: string, count = 6): string {
	const words = text.trim().split(/\s+/).slice(0, count).join(" ");
	return oneLine(words || text, 40);
}

/**
 * The prompt as it enters the transcript: line breaks stay, so a multi-line task reads as it was
 * written. The first line carries the ❯ marker, the rest indent under it.
 */
export function promptEntry(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.trimEnd()
		.split("\n")
		.map((line, index) => (index === 0 ? `❯ ${line}` : `  ${line}`))
		.join("\n");
}

/** Collapse whitespace and trim without cutting: transcript rows keep their full text. */
export function flatLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function oneLine(text: string, max: number): string {
	const flat = flatLine(text);
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function formatTokens(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

export function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m${Math.round(seconds % 60)}s`;
}
