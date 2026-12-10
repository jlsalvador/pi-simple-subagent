/**
 * pi-simple-subagent
 *
 * KISS subagents: one `pi --mode rpc` child process per subagent.
 * - `subagent` tool: the model delegates a self-contained task and gets the final answer.
 * - `subagent_stop` tool: the model stops the turn or kills (drop the process) one.
 * - `/subagents`: pick a subagent and inspect its live transcript over RPC.
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { type KeyId, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type PiSubagentConfig, resolveSubagentConfig } from "./config.ts";
import { sanitizeTerminalText } from "./sanitize.ts";
import {
	formatDuration,
	oneLine,
	Subagent,
	type SubagentDeps,
	type SubagentStatus,
} from "./subagent.ts";
import { openSubagentViewer } from "./viewer.ts";

const STATUS_KEY = "subagents";
/** Custom message type for the completion notification (rendered by this extension). */
const NOTIFICATION_TYPE = "subagent-notification";

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/**
 * Child text (a label, an error) that we hand to Pi: tool results, the notification body and the UI
 * notices are drawn by Pi, so they are terminal surfaces too and are sanitised where we compose
 * them. The final answer is the exception: it is stored raw, for the `.md` file and the reader.
 */
const safeText = sanitizeTerminalText;
/** The label as it appears in a tool result: the parent model also fills it, so it is not trusted. */
const labelOf = (subagent: Subagent) => safeText(subagent.label);

/**
 * Resolve the model reference handed to the child.
 *
 * Blank counts as unset: a model that fills the optional `model` parameter with "" (or a stray
 * empty `PI_SUBAGENT_MODEL`) must not shadow the session model, which would leave the child on
 * its own default.
 */
function resolveModel(
	explicit: string | undefined,
	sessionModel: { provider: string; id: string } | undefined,
): string | undefined {
	const override = explicit?.trim() || process.env.PI_SUBAGENT_MODEL?.trim();
	return (
		override ||
		(sessionModel ? `${sessionModel.provider}/${sessionModel.id}` : undefined)
	);
}

const parameters = Type.Object({
	prompt: Type.String({
		description:
			"Task for the subagent. It starts with a fresh context: include everything it needs (paths, constraints, expected output).",
	}),
	label: Type.Optional(
		Type.String({
			description:
				"Short label shown in /subagents (default: first words of the prompt)",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description:
				"Working directory for the subagent (default: the current project directory)",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				"Model override as provider/model (default: the model selected in this session)",
		}),
	),
	notifyOnCompletion: Type.Optional(
		Type.Boolean({
			description: "Notify this session when the turn finishes (default: true)",
		}),
	),
	triggerOnCompletion: Type.Optional(
		Type.Boolean({
			description:
				"That notification starts a new turn here (default: true); false keeps it passive",
		}),
	),
});

/** UNIX-style stop/kill: `kill -STOP` vs `kill -KILL`. */
const stopParameters = Type.Object({
	id: Type.String({
		description: "Subagent id (e.g. sa-1) or the label it was started with",
	}),
	signal: Type.Optional(
		Type.Union([Type.Literal("stop"), Type.Literal("kill")], {
			description:
				"stop: halt the running turn, the process stays alive (default); kill: terminate the process but keep it listed, which frees a maxRunning slot",
		}),
	),
});

export default function subagentExtension(
	pi: ExtensionAPI,
	deps: SubagentDeps = {},
) {
	// Inside a subagent (spawned by this extension): turn the whole extension off — no
	// subagent-of-subagent recursion and no /subagents command in the child.
	if (process.env.PI_SUBAGENT_CHILD) return;
	const subagents: Subagent[] = [];
	// The /subagents overlay watches the list itself: agents come and go while the modal is open,
	// and without this the rows would stay frozen at whatever it saw the moment it opened.
	const listListeners = new Set<() => void>();
	const listChanged = () => {
		for (const listener of listListeners) listener();
	};

	const running = () =>
		subagents.filter((subagent) => subagent.status === "running").length;

	/**
	 * Pi 1.8+ records usage that this session's own messages do not carry, so the footer's cost
	 * and the session stats include what the subagents spent. Older hosts lack the hook.
	 */
	const accountUsage: NonNullable<SubagentDeps["onUsage"]> = (record) => {
		if (typeof pi.appendUsage === "function") pi.appendUsage(record);
	};

	// Resolved once per cwd and reused: two small config reads per session, not per event.
	let config: { cwd: string; value: PiSubagentConfig } | undefined;
	const settings = (ctx: ExtensionContext): PiSubagentConfig => {
		if (config?.cwd !== ctx.cwd) {
			config = { cwd: ctx.cwd, value: resolveSubagentConfig(ctx.cwd) };
		}
		return config.value;
	};

	// Footer status: skip redundant updates, since agents notify on every streamed event.
	let statusCtx: ExtensionContext | undefined;
	let lastRunning = -1;
	const status = (ctx?: ExtensionContext) => {
		if (ctx) statusCtx = ctx;
		if (!statusCtx) return;
		const count = running();
		if (count === lastRunning) return;
		lastRunning = count;
		statusCtx.ui.setStatus(
			STATUS_KEY,
			count ? `◉ ${count} subagent${count === 1 ? "" : "s"}` : undefined,
		);
	};

	/**
	 * Completion notification, bg-tasks style: the tool no longer waits for the turn,
	 * so a terminal state is delivered as a steering message that can wake this session.
	 */
	const notifyCompletion = (subagent: Subagent) => {
		if (!subagent.notifyOnCompletion) return;
		const status = subagent.status;
		const resultFile = subagent.resultFile;
		// With a file, the answer is a path: the parent reads it only when it needs the content.
		const guidance =
			"The turn is over and this result is final. Do not call the subagent tool or /subagents to re-check." +
			(resultFile
				? " The full answer is in <result-file>: read it when you need the content."
				: "");
		const body = [
			"<subagent-notification>",
			`  <id>${subagent.id}</id>`,
			`  <label>${escapeXml(labelOf(subagent))}</label>`,
			`  <status>${status}</status>`,
			subagent.error
				? `  <error>${escapeXml(safeText(subagent.error))}</error>`
				: "",
			`  <duration-seconds>${(subagent.durationMs / 1000).toFixed(1)}</duration-seconds>`,
			subagent.tokens ? `  <tokens>${subagent.tokens}</tokens>` : "",
			subagent.sessionFile
				? `  <session-file>${escapeXml(subagent.sessionFile)}</session-file>`
				: "",
			// The whole answer lives on disk next to the session file: the parent reads it when
			// it needs the content, instead of carrying a truncated copy in every notification.
			resultFile ? `  <result-file>${escapeXml(resultFile)}</result-file>` : "",
			subagent.result
				? `  <result-chars>${subagent.result.trim().length}</result-chars>`
				: "",
			// Inline preview only when there is no file to read (no session file, failed write).
			resultFile
				? ""
				: `  <result>${escapeXml(
						safeText(oneLine(subagent.result, 4_000)) || "(no output)",
					)}</result>`,
			`  <guidance>${escapeXml(guidance)}</guidance>`,
			"</subagent-notification>",
		]
			.filter(Boolean)
			.join("\n");
		try {
			pi.sendMessage(
				{
					customType: NOTIFICATION_TYPE,
					content: body,
					display: true,
					details: detailsOf(subagent),
				},
				{ deliverAs: "steer", triggerTurn: subagent.triggerOnCompletion },
			);
		} catch (error) {
			statusCtx?.ui.notify(
				`Could not deliver the subagent notification: ${safeText(error instanceof Error ? error.message : String(error))}`,
				"error",
			);
		}
	};

	/** Stop refreshing the footer for a subagent that leaves the list. */
	const subscriptions = new Map<Subagent, () => void>();
	/** Last observed status per subagent, to notify only on running → terminal. */
	const lastStatus = new Map<Subagent, SubagentStatus>();
	const watch = (subagent: Subagent) => {
		lastStatus.set(subagent, subagent.status);
		subscriptions.set(
			subagent,
			subagent.subscribe(() => {
				const previous = lastStatus.get(subagent);
				const current = subagent.status;
				lastStatus.set(subagent, current);
				if (previous === "running" && current !== "running")
					notifyCompletion(subagent);
				status();
			}),
		);
	};
	const unwatch = (subagent: Subagent) => {
		subscriptions.get(subagent)?.();
		subscriptions.delete(subagent);
		lastStatus.delete(subagent);
	};

	/** Delete an entry from /subagents: remove it from the list and stop the process. */
	const remove = async (subagent: Subagent) => {
		const at = subagents.indexOf(subagent);
		if (at >= 0) subagents.splice(at, 1);
		unwatch(subagent);
		await subagent.dispose();
		listChanged();
	};

	const keep = (ctx: ExtensionContext, subagent: Subagent) => {
		subagents.push(subagent);
		watch(subagent);
		const maxRetained = settings(ctx).maxRetained;
		if (subagents.length > maxRetained) {
			const idle = subagents.findIndex(
				(entry) => entry.status !== "running" && entry !== subagent,
			);
			if (idle >= 0) {
				const [evicted] = subagents.splice(idle, 1);
				if (evicted) {
					unwatch(evicted);
					void evicted.dispose();
				}
			}
		}
		status(ctx);
		listChanged();
	};

	/** Find a subagent by id, falling back to an exact (case-insensitive) label. */
	const resolve = (ref: string): { subagent: Subagent } | { error: string } => {
		const wanted = ref.trim();
		const byId = subagents.find((entry) => entry.id === wanted);
		if (byId) return { subagent: byId };
		const lowered = wanted.toLowerCase();
		const byLabel = subagents.filter(
			(entry) => entry.label.toLowerCase() === lowered,
		);
		if (byLabel.length === 1) return { subagent: byLabel[0] as Subagent };
		if (byLabel.length > 1) {
			return {
				error: safeText(
					`${byLabel.length} subagents are labelled "${wanted}": ${byLabel
						.map((entry) => `${entry.id} (${entry.status})`)
						.join(", ")}. Retry with one of those ids.`,
				),
			};
		}
		const known = subagents.length
			? subagents
					.map((entry) => `${entry.id} (${entry.label}, ${entry.status})`)
					.join(", ")
			: "none";
		return {
			error: safeText(`No subagent "${wanted}". Known subagents: ${known}.`),
		};
	};

	// --- tool -----------------------------------------------------------------

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a self-contained task to a fresh Pi subagent running as an RPC child process. The subagent works in its own session with the standard tools. The call returns as soon as the child is running; the final answer arrives later as a subagent-notification message. Use it for independent work that would otherwise flood this context (broad searches, multi-file edits, reviews). Several calls in one message run in parallel.",
		promptSnippet:
			"Delegate a self-contained task to a fresh Pi subagent; the answer arrives as a notification",
		promptGuidelines: [
			"Use the subagent tool for independent, well-scoped work: give it the full context it needs, since it cannot see this conversation.",
			"Do not use the subagent tool for tiny tasks you can do in one or two tool calls yourself.",
			"Launch several subagents in one message only when their tasks are independent.",
			"A started subagent reports back with a subagent-notification message; do not poll it with the tool or /subagents.",
		],
		parameters,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const cfg = settings(ctx);
			const runningNow = running();
			if (runningNow >= cfg.maxRunning) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Too many running subagents (${runningNow}/${cfg.maxRunning}). Wait for one to finish, or raise maxRunning in pi-subagent.json.`,
						},
					],
					details: { running: runningNow, maxRunning: cfg.maxRunning },
				};
			}
			const subagent = new Subagent(
				{
					prompt: params.prompt,
					label: params.label,
					cwd: params.cwd,
					// Default: the model selected in this session (PI_SUBAGENT_MODEL overrides it for cost control).
					model: resolveModel(params.model, ctx.model),
					sessionDir: cfg.sessionDir,
					notifyOnCompletion: params.notifyOnCompletion,
					triggerOnCompletion: params.triggerOnCompletion,
				},
				{
					...deps,
					onUsage: deps.onUsage ?? accountUsage,
					turnTimeoutMs: cfg.timeoutSeconds * 1000,
				},
			);
			keep(ctx, subagent);
			status(ctx);
			onUpdate?.({
				content: [
					{
						type: "text",
						text: `${subagent.id} started: ${labelOf(subagent)}`,
					},
				],
				details: detailsOf(subagent),
			});

			const cancel = () => void subagent.stop();
			signal?.addEventListener("abort", cancel);
			try {
				await subagent.start();
			} catch (error) {
				subagent.fail(error);
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Subagent ${subagent.id} failed: ${safeText(subagent.error ?? "unknown error")}`,
						},
					],
					details: detailsOf(subagent),
				};
			} finally {
				signal?.removeEventListener("abort", cancel);
				status(ctx);
			}

			return {
				content: [
					{
						type: "text",
						text: `${subagent.id} started: ${labelOf(subagent)}. A notification will arrive when it finishes; do not poll it.`,
					},
				],
				details: detailsOf(subagent),
			};
		},
	});

	// --- subagent_stop ---------------------------------------------------------
	// UNIX-style, as in `kill -STOP` / `kill -KILL`.

	pi.registerTool({
		name: "subagent_stop",
		label: "Subagent stop",
		description:
			'Stop or kill a subagent, UNIX style. `signal: "stop"` (default) stops its running turn and keeps the process alive so it stays inspectable; `signal: "kill"` cuts the work in progress by terminating the process but keeps the entry listed, which also frees a slot under maxRunning. Target it by id (e.g. sa-1) or by the label it was started with.',
		promptSnippet:
			"Stop or kill a subagent UNIX-style (stop halts the turn and keeps the process, kill interrupts the work in progress by terminating it)",
		promptGuidelines: [
			"Do not launch a duplicate to cancel work: stop the running subagent with subagent_stop.",
			'subagent_stop with signal: "stop" stops the turn but keeps the process; signal: "kill" interrupts the work in progress by terminating the process and frees a maxRunning slot.',
		],
		parameters: stopParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const signal = params.signal ?? "stop";
			const found = resolve(params.id);
			if ("error" in found) {
				return {
					isError: true,
					content: [{ type: "text", text: found.error }],
					details: { id: params.id, signal },
				};
			}
			const subagent = found.subagent;

			if (signal === "stop" && subagent.status !== "running") {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `${subagent.id} (${labelOf(subagent)}) is not running (${subagent.status}); nothing to stop. Use signal: "kill" to release it.`,
						},
					],
					details: detailsOf(subagent),
				};
			}

			if (signal === "kill") {
				await subagent.kill();
				status(ctx);
				return {
					content: [
						{
							type: "text",
							text: `${subagent.id} (${labelOf(subagent)}) killed: the work in progress was interrupted, the process is gone, it stays listed and it frees a maxRunning slot.`,
						},
					],
					details: detailsOf(subagent),
				};
			}

			await subagent.stop();
			status(ctx);
			return {
				content: [
					{
						type: "text",
						text: `${subagent.id} (${labelOf(subagent)}) stopped: the turn ended and the process stays alive for inspection; a notification reports it as stopped. Use signal: "kill" to remove it.`,
					},
				],
				details: detailsOf(subagent),
			};
		},
	});

	// --- /subagents -----------------------------------------------------------

	const openSubagentsViewer = async (ctx: ExtensionContext) => {
		// Open on the newest agent: that is the row the list leads with.
		let index = Math.max(0, subagents.length - 1);
		status(ctx);
		while (true) {
			const { action, index: ended } = await openSubagentViewer(
				ctx,
				subagents,
				index,
				{
					// The rows follow the shared list live, so a subagent started while the modal is
					// open shows up (and the selection stays on its own agent).
					onListChange: (listener) => {
						listListeners.add(listener);
						return () => listListeners.delete(listener);
					},
				},
			);
			index = Math.min(ended, Math.max(0, subagents.length - 1));

			if (action === "close") return;
			// The list can become empty while open (last agent evicted); show the empty state.
			if (subagents.length === 0) continue;
			const subagent = subagents[index];

			if (action === "delete") {
				await remove(subagent);
				status(ctx);
				index = Math.min(index, Math.max(0, subagents.length - 1));
				continue;
			}

			const text = await ctx.ui.input(
				`Message to ${subagent.id}`,
				subagent.status === "running"
					? "steer the current run"
					: "start a follow-up turn",
			);
			if (text?.trim()) {
				try {
					await subagent.send(text);
				} catch (error) {
					ctx.ui.notify(
						`Could not send: ${safeText(error instanceof Error ? error.message : String(error))}`,
						"error",
					);
				}
			}
		}
	};

	pi.registerCommand("subagents", {
		description: "Inspect subagents: live transcript, stop, steer or kill",
		handler: async (_args: string, ctx: ExtensionCommandContext) =>
			openSubagentsViewer(ctx),
	});

	pi.registerShortcut("ctrl+alt+a" satisfies KeyId, {
		description: "Open the subagents viewer",
		handler: (ctx) => void openSubagentsViewer(ctx),
	});

	pi.registerMessageRenderer<ReturnType<typeof detailsOf>>(
		NOTIFICATION_TYPE,
		(message, _options, theme) => {
			const details = message.details;
			const status = details?.status ?? "done";
			const color: ThemeColor =
				status === "done"
					? "success"
					: status === "stopped"
						? "warning"
						: status === "error" || status === "killed"
							? "error"
							: "accent";
			const label = sanitizeTerminalText(details?.label ?? "subagent");
			const id = sanitizeTerminalText(details?.id ?? "subagent");
			const meta = [
				details?.durationMs ? formatDuration(details.durationMs) : "",
				details?.tokens ? `↕${Math.round(details.tokens / 1000)}k` : "",
			]
				.filter(Boolean)
				.join(" · ");
			return new Text(
				`${theme.fg(color, `[subagent ${status}]`)} ${theme.fg("accent", label)} ${theme.fg("dim", `(${id})`)}${meta ? ` ${theme.fg("dim", meta)}` : ""}`,
				0,
				0,
			);
		},
	);

	// --- lifecycle ------------------------------------------------------------

	pi.on("session_shutdown", async () => {
		await Promise.all(subagents.splice(0).map(remove));
	});

	pi.on("session_start", async (_event, ctx) => {
		await Promise.all(subagents.splice(0).map(remove));
		status(ctx);
	});
}

function detailsOf(subagent: Subagent) {
	return {
		id: subagent.id,
		label: labelOf(subagent),
		status: subagent.status,
		model: subagent.model || undefined,
		tokens: subagent.tokens || undefined,
		durationMs: subagent.durationMs || undefined,
		sessionFile: subagent.sessionFile,
		result: subagent.result
			? safeText(oneLine(subagent.result, 2000))
			: undefined,
		error: subagent.error ? safeText(subagent.error) : undefined,
	};
}
