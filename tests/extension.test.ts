import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import subagentExtension from "../src/extension.ts";
import { FakeRpcClient } from "./harness.ts";

const roots: string[] = [];
after(() => {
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

function boot(client: FakeRpcClient) {
	const tools: RegisteredTool[] = [];
	const renderers: Array<{ type: string; render: MessageRenderer }> = [];
	const messages: Array<{ message: unknown; options: unknown }> = [];
	const statuses: Array<string | undefined> = [];
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		registerCommand: () => {},
		registerShortcut: () => {},
		registerMessageRenderer: (type: string, render: MessageRenderer) =>
			renderers.push({ type, render }),
		on: () => {},
		sendMessage: (message: unknown, options: unknown) =>
			messages.push({ message, options }),
	};
	const started = subagentExtension(pi as never, {
		createClient: () => client,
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
	const tool = tools[0];
	assert.ok(tool, "the subagent tool is registered");
	return { tool, renderers, messages, statuses, ctx };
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
	assert.match(message.content, /<result>all good<\/result>/);
	assert.match(message.content, /<tokens>1200<\/tokens>/);
	assert.equal(message.details.status, "done");
	assert.equal(message.details.label, "review");
	assert.deepEqual(messages[0]?.options, {
		deliverAs: "steer",
		triggerTurn: true,
	});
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
