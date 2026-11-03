/**
 * pi-simple-subagent
 *
 * KISS subagents: one `pi --mode rpc` child process per subagent.
 * - `subagent` tool: the model delegates a self-contained task and gets the final answer.
 * - `/subagents`: pick a subagent and inspect its live transcript over RPC.
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	DEFAULT_TIMEOUT_MS,
	MAX_SUBAGENTS,
	Subagent,
	formatDuration,
	formatTokens,
	oneLine,
} from "./subagent.ts";
import { openSubagentViewer } from "./viewer.ts";

const STATUS_KEY = "subagents";

const parameters = Type.Object({
	prompt: Type.String({
		description:
			"Task for the subagent. It starts with a fresh context: include everything it needs (paths, constraints, expected output).",
	}),
	label: Type.Optional(Type.String({ description: "Short label shown in /subagents (default: first words of the prompt)" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent (default: the current project directory)" })),
	model: Type.Optional(
		Type.String({ description: "Model override as provider/model (default: the model selected in this session)" }),
	),
});

export default function subagentExtension(pi: ExtensionAPI) {
	// Inside a subagent (spawned by this extension): turn the whole extension off — no
	// subagent-of-subagent recursion and no /subagents command in the child.
	if (process.env.PI_SUBAGENT_CHILD) return;
	const subagents: Subagent[] = [];

	const running = () => subagents.filter((subagent) => subagent.status === "running").length;

	const status = (ctx: ExtensionContext) => {
		const count = running();
		ctx.ui.setStatus(STATUS_KEY, count ? `◉ ${count} subagent${count === 1 ? "" : "s"}` : undefined);
	};

	const keep = (ctx: ExtensionContext, subagent: Subagent) => {
		subagents.push(subagent);
		if (subagents.length <= MAX_SUBAGENTS) return;
		const idle = subagents.findIndex((entry) => entry.status !== "running" && entry !== subagent);
		if (idle >= 0) {
			const [evicted] = subagents.splice(idle, 1);
			void evicted.dispose();
		}
		status(ctx);
	};

	const drop = async (subagent: Subagent) => {
		const index = subagents.indexOf(subagent);
		if (index >= 0) subagents.splice(index, 1);
		await subagent.dispose();
	};

	// --- tool -----------------------------------------------------------------

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a self-contained task to a fresh Pi subagent running as an RPC child process. The subagent works in its own session with the standard tools and returns its final answer. Use it for independent work that would otherwise flood this context (broad searches, multi-file edits, reviews). Several calls in one message run in parallel.",
		promptSnippet: "Delegate a self-contained task to a fresh Pi subagent and get its final answer",
		promptGuidelines: [
			"Use the subagent tool for independent, well-scoped work: give it the full context it needs, since it cannot see this conversation.",
			"Do not use the subagent tool for tiny tasks you can do in one or two tool calls yourself.",
			"Launch several subagents in one message only when their tasks are independent.",
		],
		parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const subagent = new Subagent({
				prompt: params.prompt,
				label: params.label,
				cwd: params.cwd,
				// Default: the model selected in this session (PI_SUBAGENT_MODEL overrides it for cost control).
				model: params.model ?? process.env.PI_SUBAGENT_MODEL ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
			});
			keep(ctx, subagent);
			status(ctx);
			onUpdate?.({
				content: [{ type: "text", text: `${subagent.id} started: ${subagent.label}` }],
				details: detailsOf(subagent),
			});

			const abort = () => void subagent.abort();
			signal?.addEventListener("abort", abort);
			try {
				await subagent.start();
				const outcome = await subagent.wait(DEFAULT_TIMEOUT_MS);
				const details = detailsOf(subagent);

				if (subagent.status === "error") {
					return {
						isError: true,
						content: [{ type: "text", text: `Subagent ${subagent.id} failed: ${subagent.error}` }],
						details,
					};
				}
				if (subagent.status === "aborted") {
					return {
						content: [{ type: "text", text: `Subagent ${subagent.id} was aborted after ${formatDuration(subagent.durationMs)}.` }],
						details,
					};
				}
				const notes = outcome === "timeout" ? `\n\n(it did not settle within ${formatDuration(DEFAULT_TIMEOUT_MS)} and was aborted)` : "";
				return {
					content: [
						{
							type: "text",
							text: `Subagent ${subagent.id} finished in ${formatDuration(subagent.durationMs)}.\n\n${subagent.result || "(no output)"}${notes}\n\nInspect it with /subagents (session: ${subagent.sessionFile ?? "n/a"}).`,
						},
					],
					details,
				};
			} catch (error) {
				subagent.fail(error);
				return {
					isError: true,
					content: [{ type: "text", text: `Subagent ${subagent.id} failed: ${subagent.error}` }],
					details: detailsOf(subagent),
				};
			} finally {
				signal?.removeEventListener("abort", abort);
				status(ctx);
			}
		},
	});

	// --- /subagents -----------------------------------------------------------

	pi.registerCommand("subagents", {
		description: "Inspect subagents: live transcript, abort, steer or drop",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (subagents.length === 0) {
				ctx.ui.notify("No subagents in this session yet.", "info");
				return;
			}

			let reopen = true;
			while (reopen) {
				reopen = false;
				if (subagents.length === 0) return;

				const options = [...subagents]
					.reverse()
					.map((subagent) => optionOf(subagent));
				const choice = await ctx.ui.select("Subagents", options);
				if (!choice) return;
				const subagent = subagents[options.indexOf(choice)];
				if (!subagent) continue;

				const action = await openSubagentViewer(ctx, subagent);
				if (action === "send") {
					const text = await ctx.ui.input(
						`Message to ${subagent.id}`,
						subagent.status === "running" ? "steer the current run" : "start a follow-up turn",
					);
					if (text?.trim()) {
						try {
							await subagent.send(text);
						} catch (error) {
							ctx.ui.notify(`Could not send: ${error instanceof Error ? error.message : String(error)}`, "error");
						}
					}
					reopen = true;
				} else if (action === "drop") {
					await drop(subagent);
					status(ctx);
					reopen = true;
				}
			}
		},
	});

	// --- lifecycle ------------------------------------------------------------

	pi.on("session_shutdown", async () => {
		const all = subagents.splice(0);
		await Promise.all(all.map((subagent) => subagent.dispose()));
	});

	pi.on("session_start", async () => {
		const stale = subagents.splice(0);
		await Promise.all(stale.map((subagent) => subagent.dispose()));
	});
}

function optionOf(subagent: Subagent): string {
	const icon = { running: "◉", done: "●", aborted: "◌", error: "✗" }[subagent.status];
	const duration = subagent.status === "running" ? Date.now() - subagent.startedAt : subagent.durationMs;
	const tokens = subagent.tokens ? ` · ${formatTokens(subagent.tokens)} tok` : "";
	return `${icon} ${subagent.id} · ${subagent.label} · ${subagent.status} · ${formatDuration(duration)}${tokens}`;
}

function detailsOf(subagent: Subagent) {
	return {
		id: subagent.id,
		label: subagent.label,
		status: subagent.status,
		model: subagent.model || undefined,
		tokens: subagent.tokens || undefined,
		durationMs: subagent.durationMs || undefined,
		sessionFile: subagent.sessionFile,
		result: subagent.result ? oneLine(subagent.result, 2000) : undefined,
		error: subagent.error,
	};
}
