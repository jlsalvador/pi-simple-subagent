import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import subagentExtension from "../src/extension.ts";
import {
	bodyRows,
	cleanupTempSessions,
	FakeRpcClient,
	fakeTui,
	renderRows,
	type TestComponent,
} from "./harness.ts";

const roots: string[] = [];
after(() => {
	cleanupTempSessions();
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempCwd(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-extension-"));
	roots.push(dir);
	return dir;
}

type MessageRenderer = (
	message: { details?: Record<string, unknown> },
	options: unknown,
	theme: { fg(color: string, value: string): string },
) => { render(width: number): string[] };

interface RegisteredTool {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
		details?: unknown;
	}>;
}

interface RegisteredCommand {
	handler: (args: string, ctx: unknown) => Promise<void> | void;
}
function boot(client?: FakeRpcClient) {
	const tools: RegisteredTool[] = [];
	const commands = new Map<string, RegisteredCommand>();
	const renderers: Array<{ type: string; render: MessageRenderer }> = [];
	const messages: Array<{ message: unknown; options: unknown }> = [];
	const statuses: Array<string | undefined> = [];
	const usages: Array<Record<string, unknown>> = [];
	/** Options the extension handed to createClient (spawn args live here). */
	const spawns: Array<{ args?: string[] }> = [];
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		registerCommand: (name: string, definition: RegisteredCommand) =>
			commands.set(name, definition),
		registerShortcut: () => {},
		registerMessageRenderer: (type: string, render: MessageRenderer) =>
			renderers.push({ type, render }),
		on: () => {},
		sendMessage: (message: unknown, options: unknown) =>
			messages.push({ message, options }),
		appendUsage: (record: Record<string, unknown>) => usages.push(record),
	};
	const started = subagentExtension(pi as never, {
		createClient: (options: { args?: string[] }) => {
			spawns.push(options);
			return client ?? new FakeRpcClient();
		},
	});
	assert.equal(started, undefined);
	const ctx = {
		mode: "tui",
		cwd: tempCwd(),
		model: undefined,
		ui: {
			setStatus: (_key: string, value: string | undefined) =>
				statuses.push(value),
			notify: () => {},
			custom: () => {
				throw new Error("no custom UI in this test");
			},
		},
	};
	const tool = tools.find((entry) => entry.name === "subagent");
	const stopTool = tools.find((entry) => entry.name === "subagent_stop");
	assert.ok(tool, "the subagent tool is registered");
	assert.ok(stopTool, "the subagent_stop tool is registered");
	return {
		tool,
		stopTool,
		commands,
		renderers,
		messages,
		statuses,
		usages,
		spawns,
		ctx,
	};
}

const text = (result: { content: Array<{ text: string }> }) =>
	result.content.map((part) => part.text).join("\n");

test("the tool returns as soon as the child runs, and the settle notifies", async () => {
	const client = new FakeRpcClient();
	const { tool, messages, ctx } = boot(client);

	const result = await tool.execute(
		"call-1",
		{ prompt: "review" },
		undefined,
		undefined,
		ctx,
	);

	assert.equal(result.isError, undefined);
	assert.match(text(result), /^sa-\d+ started: review/);
	assert.match(text(result), /notification/);
	// Nothing is delivered yet: the turn is still running.
	assert.equal(messages.length, 0);

	client.assistantMessage("all good", 1_200);
	client.settle();

	assert.equal(messages.length, 1);
	const message = messages[0]?.message as {
		customType: string;
		content: string;
		display: boolean;
		details: { status: string; label: string };
	};
	assert.equal(message.customType, "subagent-notification");
	assert.equal(message.display, true);
	assert.match(message.content, /<status>done<\/status>/);
	// The answer travels as a path, not as a truncated copy in the parent's context.
	assert.doesNotMatch(message.content, /<result>/);
	assert.match(message.content, /<result-chars>8<\/result-chars>/);
	const resultFile = /<result-file>(.+?)<\/result-file>/.exec(
		message.content,
	)?.[1];
	assert.equal(resultFile, client.sessionFile?.replace(/\.jsonl$/, ".md"));
	assert.equal(readFileSync(resultFile as string, "utf8"), "all good\n");
	assert.match(message.content, /read it when you need the content/);
	assert.match(message.content, /<tokens>1200<\/tokens>/);
	assert.equal(message.details.status, "done");
	assert.equal(message.details.label, "review");
	assert.deepEqual(messages[0]?.options, {
		deliverAs: "steer",
		triggerTurn: true,
	});
});

test("the full answer lands in a .md beside the session file, newlines intact", async () => {
	const client = new FakeRpcClient();
	const { tool, messages, ctx } = boot(client);

	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	const answer = "# Review\n\n- one\n- two\n\n```ts\nconst x = 1;\n```";
	client.assistantMessage(`${answer}\n`, 900);
	client.settle();

	const sent = messages[0]?.message as { content: string };
	const body = sent.content;
	assert.doesNotMatch(body, /<result>/);
	assert.match(
		body,
		new RegExp(`<result-chars>${answer.length}</result-chars>`),
	);
	const file = /<result-file>(.+?)<\/result-file>/.exec(body)?.[1];
	assert.equal(file, client.sessionFile?.replace(/\.jsonl$/, ".md"));
	// Markdown structure survives: nothing is flattened into a single line.
	assert.equal(readFileSync(file as string, "utf8"), `${answer}\n`);
});

test("without a session file the notification falls back to an inline preview", async () => {
	const client = new FakeRpcClient();
	client.sessionFile = undefined;
	const { tool, messages, ctx } = boot(client);

	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	client.assistantMessage("all good", 10);
	client.settle();

	const sent = messages[0]?.message as { content: string };
	const body = sent.content;
	assert.doesNotMatch(body, /<result-file>/);
	assert.match(body, /<result>all good<\/result>/);
});

test("the child's usage is recorded in this session, so the footer cost includes it", async () => {
	const client = new FakeRpcClient();
	const { tool, usages, ctx } = boot(client);

	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	const usage = {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
	};
	client.assistantMessage("done", 15, {
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage,
	});

	assert.equal(usages.length, 1);
	const record = usages[0] as Record<string, unknown>;
	assert.equal(record.kind, "subagent");
	assert.equal(record.provider, "anthropic");
	assert.equal(record.model, "claude-sonnet-4-5");
	assert.deepEqual(record.usage, usage);
	assert.match(String(record.note), /^sa-\d+ review$/);
});

test("notifyOnCompletion: false suppresses the notification", async () => {
	const client = new FakeRpcClient();
	const { tool, messages, ctx } = boot(client);

	await tool.execute(
		"call-1",
		{ prompt: "review", notifyOnCompletion: false },
		undefined,
		undefined,
		ctx,
	);
	client.settle();

	assert.equal(messages.length, 0);
});

test("triggerOnCompletion: false keeps the notification passive", async () => {
	const client = new FakeRpcClient();
	const { tool, messages, ctx } = boot(client);

	await tool.execute(
		"call-1",
		{ prompt: "review", triggerOnCompletion: false },
		undefined,
		undefined,
		ctx,
	);
	client.settle();

	assert.deepEqual(messages[0]?.options, {
		deliverAs: "steer",
		triggerTurn: false,
	});
});

test("the footer follows a settlement that happens outside a tool call", async () => {
	const client = new FakeRpcClient();
	const { tool, statuses, ctx } = boot(client);

	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	assert.ok(statuses.includes("◉ 1 subagent"));

	client.settle();
	assert.equal(statuses.at(-1), undefined);
});

test("/subagents: a subagent started while the modal is open joins the list", async () => {
	const client = new FakeRpcClient();
	const { tool, commands, ctx } = boot(client);

	// Open the modal through the real command handler, with a fake TUI behind it: `custom` hands
	// the overlay a `done` callback, so the handler stays pending until the overlay closes.
	const { tui, theme } = fakeTui();
	let component: TestComponent | undefined;
	const viewerCtx = {
		...ctx,
		ui: {
			...ctx.ui,
			custom: (
				factory: (
					tui: unknown,
					theme: unknown,
					keybindings: unknown,
					done: (value: unknown) => void,
				) => unknown,
			) =>
				new Promise((resolve) => {
					component = factory(tui, theme, {}, resolve) as TestComponent;
				}),
		},
	};
	const command = commands.get("subagents");
	assert.ok(command, "the /subagents command is registered");
	const opened = command.handler("", viewerCtx);
	await Promise.resolve();

	// Nothing to list yet: the overlay shows the empty state.
	const before = bodyRows(renderRows(component as TestComponent, 72));
	assert.equal(before.filter((row) => /sa-\d/.test(row)).length, 0);

	// The parent starts a subagent while the modal stays open: the rows must not stay frozen.
	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	const body = bodyRows(renderRows(component as TestComponent, 72));
	assert.equal(body.length, 1, body.join("\n"));
	// The new agent is listed (and selected: it is the only row and the newest).
	assert.match(body[0] ?? "", /sa-\d+ · ◉ waiting · review/);
	assert.ok((body[0] ?? "").includes("›"), body[0]);

	(component as TestComponent).handleInput("q");
	await opened;
});

test("the spawn is refused once maxRunning is reached", async () => {
	process.env.PI_SUBAGENT_MAX_RUNNING = "1";
	try {
		const client = new FakeRpcClient();
		const { tool, ctx } = boot(client);

		const first = await tool.execute(
			"call-1",
			{ prompt: "one" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(first.isError, undefined);

		const second = await tool.execute(
			"call-2",
			{ prompt: "two" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(second.isError, true);
		assert.match(text(second), /Too many running subagents \(1\/1\)/);
	} finally {
		delete process.env.PI_SUBAGENT_MAX_RUNNING;
	}
});

test("a spawn failure is reported as an error result", async () => {
	const client = new FakeRpcClient();
	client.startError = new Error("cannot locate the Pi CLI");
	const { tool, ctx } = boot(client);

	const result = await tool.execute(
		"call-1",
		{ prompt: "review" },
		undefined,
		undefined,
		ctx,
	);

	assert.equal(result.isError, true);
	assert.match(text(result), /cannot locate the Pi CLI/);
});

test("the notification renderer prints one compact line", () => {
	const client = new FakeRpcClient();
	const { renderers } = boot(client);
	const renderer = renderers[0];
	assert.ok(renderer);
	assert.equal(renderer.type, "subagent-notification");

	const theme = { fg: (_color: string, value: string) => value };
	const component = renderer.render(
		{
			details: {
				id: "sa-1",
				label: "review",
				status: "done",
				durationMs: 65_000,
				tokens: 116_000,
			},
		},
		{},
		theme,
	);
	const line = component.render(200).join("");
	assert.match(line, /\[subagent done\] review \(sa-1\) 1m5s · ↕116k/);
});

test("tool results and the notification body are sanitised where we compose them", async () => {
	const ESC = String.fromCharCode(27);
	const BEL = String.fromCharCode(7);
	const client = new FakeRpcClient();
	const { tool, stopTool, messages, ctx } = boot(client);

	// The parent model fills the label, so a child label is not trusted either.
	const started = await tool.execute(
		"call-1",
		{ prompt: "review", label: `evil${ESC}[2J` },
		undefined,
		undefined,
		ctx,
	);
	assert.ok(text(started).includes("evil␛[2J"), text(started));
	assert.ok(!text(started).includes(`${ESC}[2J`));

	// A lookup that fails lists every label: same surface, same treatment.
	const missing = await stopTool.execute(
		"call-2",
		{ id: "nope" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(text(missing), /Known subagents: sa-\d+ \(evil␛\[2J, running\)/);

	const answer = `${ESC}]0;owned${BEL}all done`;
	client.assistantMessage(answer, 100);
	client.settle();

	const message = messages[0]?.message as {
		content: string;
		details: { label: string; result: string };
	};
	assert.ok(!message.content.includes(ESC), message.content);
	assert.ok(
		message.content.includes("<label>evil␛[2J</label>"),
		message.content,
	);
	assert.equal(message.details.label, "evil␛[2J");
	assert.equal(message.details.result, "␛]0;owned␇all done");
	// The answer file keeps the raw text: it is the reader's copy, not a terminal surface.
	const resultFile = /<result-file>(.+?)<\/result-file>/.exec(
		message.content,
	)?.[1];
	assert.ok(resultFile);
	assert.equal(readFileSync(resultFile as string, "utf8"), `${answer}\n`);
});

test("subagent_stop stops the running turn by id and keeps the agent", async () => {
	const client = new FakeRpcClient();
	const { tool, stopTool, messages, ctx } = boot(client);

	const started = await tool.execute(
		"call-1",
		{ prompt: "review", label: "review" },
		undefined,
		undefined,
		ctx,
	);
	const id = /^(sa-\d+)/.exec(text(started))?.[1];
	assert.ok(id, "the start result carries the id");

	const result = await stopTool.execute(
		"call-2",
		{ id },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.isError, undefined);
	assert.equal(client.abortCalls, 1);
	assert.match(text(result), /stopped: the turn ended/);

	// The process stays alive, so the settlement still reports it as stopped.
	client.settle(true);
	assert.equal(messages.length, 1);
	const message = messages[0]?.message as { content: string };
	assert.match(message.content, /<status>stopped<\/status>/);
});

test("subagent_stop resolves a label and kills the process", async () => {
	const client = new FakeRpcClient();
	const { tool, stopTool, ctx } = boot(client);

	const started = await tool.execute(
		"call-1",
		{ prompt: "review", label: "review" },
		undefined,
		undefined,
		ctx,
	);
	const id = /^(sa-\d+)/.exec(text(started))?.[1];

	const result = await stopTool.execute(
		"call-2",
		{ id: "review", signal: "kill" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.isError, undefined);
	assert.match(text(result), new RegExp(`${id} \\(review\\) killed`));

	// The entry stays listed, so resolving the same label still finds it; the process is
	// already gone, so a second kill is a quiet no-op.
	const again = await stopTool.execute(
		"call-3",
		{ id: "review", signal: "kill" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(again.isError, undefined);
	assert.match(text(again), new RegExp(`${id} \\(review\\) killed`));
});

test("subagent_stop refuses to stop an agent that is not running", async () => {
	const client = new FakeRpcClient();
	const { tool, stopTool, ctx } = boot(client);

	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	client.settle();

	const result = await stopTool.execute(
		"call-2",
		{ id: "review" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.isError, true);
	assert.match(text(result), /\(review\) is not running \(done\)/);
});

test("subagent_stop asks for an id when a label is ambiguous", async () => {
	const { tool, stopTool, ctx } = boot();

	const first = await tool.execute(
		"call-1",
		{ prompt: "one", label: "review" },
		undefined,
		undefined,
		ctx,
	);
	const second = await tool.execute(
		"call-2",
		{ prompt: "two", label: "review" },
		undefined,
		undefined,
		ctx,
	);
	const ids = [first, second].map(
		(result) => /^(sa-\d+)/.exec(text(result))?.[1] as string,
	);

	const result = await stopTool.execute(
		"call-3",
		{ id: "review" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.isError, true);
	for (const id of ids) assert.match(text(result), new RegExp(id));
	assert.match(text(result), /2 subagents are labelled "review"/);
});

test("a blank model parameter still inherits the session model", async () => {
	const client = new FakeRpcClient();
	const { tool, ctx, spawns } = boot(client);
	// A model often fills the optional string with "" instead of omitting it; that must not
	// shadow the session model and leave the child on its own default.
	(ctx as { model?: { provider: string; id: string } }).model = {
		provider: "opencode-go",
		id: "gpt-6-luna",
	};

	await tool.execute(
		"call-1",
		{ prompt: "review", model: "" },
		undefined,
		undefined,
		ctx,
	);
	assert.deepEqual(modelArg(spawns[0]?.args), "opencode-go/gpt-6-luna");

	await tool.execute(
		"call-2",
		{ prompt: "review", model: "anthropic/x" },
		undefined,
		undefined,
		ctx,
	);
	assert.deepEqual(modelArg(spawns[1]?.args), "anthropic/x");
});

test("no model parameter and no session model leaves the child's default alone", async () => {
	const client = new FakeRpcClient();
	const { tool, ctx, spawns } = boot(client);

	await tool.execute("call-1", { prompt: "review" }, undefined, undefined, ctx);
	assert.equal(modelArg(spawns[0]?.args), undefined);
});

/** The value of `--model` in a spawn argument list, if the extension passed one. */
function modelArg(args: string[] | undefined): string | undefined {
	const at = args?.indexOf("--model") ?? -1;
	return at >= 0 ? args?.[at + 1] : undefined;
}
