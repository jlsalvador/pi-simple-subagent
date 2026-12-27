import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import { Subagent } from "../src/subagent.ts";
import { cleanupTempSessions, FakeRpcClient } from "./harness.ts";

after(cleanupTempSessions);

async function started(options: { stopFallbackMs?: number } = {}) {
	const client = new FakeRpcClient();
	const subagent = new Subagent(
		{ prompt: "do the thing", label: "thing" },
		{ createClient: () => client, stopFallbackMs: options.stopFallbackMs },
	);
	await subagent.start();
	return { client, subagent };
}

test("tokens add up across assistant messages instead of keeping the high-water mark", async () => {
	const { client, subagent } = await started();

	client.assistantMessage("first", 1_000);
	client.assistantMessage("second", 2_500);

	assert.equal(subagent.tokens, 3_500);
});
test("transcript entries keep their full text instead of a fixed-width cut", async () => {
	const client = new FakeRpcClient();
	const prompt = "p".repeat(600);
	const subagent = new Subagent(
		{ prompt, label: "long" },
		{ createClient: () => client },
	);
	await subagent.start();
	assert.equal(subagent.lines[0], `❯ ${prompt}`);
});

test("the answer is written beside the session file, and a follow-up overwrites it", async () => {
	const { client, subagent } = await started();
	const file = `${client.sessionFile?.replace(/\.jsonl$/, "")}.md`;

	client.assistantMessage("first answer", 10);
	client.settle();
	assert.equal(subagent.resultFile, file);
	assert.equal(readFileSync(file, "utf8"), "first answer\n");

	await subagent.send("again");
	client.assistantMessage("second answer", 10);
	client.settle();
	// One file per subagent: it always holds the latest answer, never a stale copy.
	assert.equal(subagent.resultFile, file);
	assert.equal(readFileSync(file, "utf8"), "second answer\n");
});

test("the stop fallback does not close a follow-up turn started meanwhile", async () => {
	const { client, subagent } = await started({ stopFallbackMs: 20 });

	await subagent.stop();
	client.settle(true);
	assert.equal(subagent.status, "stopped");

	// The follow-up opens a new turn while the stop's fallback timer is still armed.
	await subagent.send("one more thing");
	await new Promise((resolve) => setTimeout(resolve, 50));

	// Only agent_settled may close the new turn; the stale timer must not.
	assert.equal(subagent.status, "running");
});

test("a follow-up that never answers does not inherit the previous answer", async () => {
	const { client, subagent } = await started();

	client.assistantMessage("first answer", 10);
	client.settle();
	assert.equal(subagent.result, "first answer");
	const file = subagent.resultFile;
	assert.ok(file);

	// The new turn owns its answer: the old one is not carried over while it runs.
	await subagent.send("second");
	assert.equal(subagent.result, "");
	assert.equal(subagent.resultFile, undefined);

	// Killed without a single complete assistant message: nothing to report, no stale file.
	await subagent.kill();
	assert.equal(subagent.status, "killed");
	assert.equal(subagent.result, "");
	assert.equal(subagent.resultFile, undefined);
	// The previous answer is still the file's content, but nothing points at it any more.
	assert.equal(readFileSync(file as string, "utf8"), "first answer\n");
});

test("a rejected follow-up rolls the status back instead of leaving a phantom turn", async () => {
	const { client, subagent } = await started();
	client.assistantMessage("first answer", 10);
	client.settle();
	assert.equal(subagent.status, "done");
	const file = subagent.resultFile;

	client.promptError = new Error("channel closed");
	await assert.rejects(() => subagent.send("again"), /channel closed/);

	assert.equal(subagent.status, "done");
	// No turn started, so the entry keeps the answer it never replaced.
	assert.equal(subagent.result, "first answer");
	assert.equal(subagent.resultFile, file);
	assert.ok(subagent.lines.some((line) => line.includes("channel closed")));
});

test("a prompt an extension consumes settles at once", async () => {
	const { client, subagent } = await started();
	client.settle();
	assert.equal(subagent.status, "done");

	client.promptResult = "handled";
	await subagent.send("handled by an extension");

	assert.equal(subagent.status, "done");
});

test("a child that dies mid-turn fails the turn instead of hanging", async () => {
	const { client, subagent } = await started();
	client.exit(1);

	assert.equal(subagent.status, "error");
	assert.match(subagent.error ?? "", /child exited \(code=1\)/);
});

test("an expected stop (dispose) is not reported as a failure", async () => {
	const { client, subagent } = await started();
	await subagent.dispose();
	client.exit(0);

	assert.equal(subagent.status, "running");
	assert.equal(subagent.error, undefined);
});

test("steering keeps the turn open and is forwarded", async () => {
	const { client, subagent } = await started();

	await subagent.send("steer this");

	assert.deepEqual(client.steerCalls, ["steer this"]);
	assert.equal(subagent.status, "running");
});

test("the transcript keeps only the last lines", async () => {
	const client = new FakeRpcClient();
	const subagent = new Subagent(
		{ prompt: "cap me" },
		{ createClient: () => client, maxTranscriptLines: 5 },
	);
	await subagent.start();
	subagent.lines.length = 0;

	for (let i = 1; i <= 10; i++) subagent.push(`line ${i}`);

	assert.deepEqual(subagent.lines, [
		"line 6",
		"line 7",
		"line 8",
		"line 9",
		"line 10",
	]);
});

test("a prompt keeps its line breaks in the transcript instead of being flattened", async () => {
	const client = new FakeRpcClient();
	const prompt = "first line\nsecond line\n\n  indented";
	const subagent = new Subagent({ prompt }, { createClient: () => client });
	await subagent.start();

	const [entry] = subagent.lines;
	assert.equal(entry, "❯ first line\n  second line\n  \n    indented");
	assert.equal(subagent.prompt, prompt);
});

test("a tool's outcome folds into its own ⏺ row, so parallel calls stay attributable", async () => {
	const { client, subagent } = await started();
	client.emit({
		type: "tool_execution_start",
		toolCallId: "a",
		toolName: "bash",
		args: { command: "grep one PLAN.md" },
	});
	client.emit({
		type: "tool_execution_start",
		toolCallId: "b",
		toolName: "bash",
		args: { command: "grep two PLAN.md" },
	});
	client.emit({
		type: "tool_execution_end",
		toolCallId: "b",
		toolName: "bash",
		result: "x",
		isError: true,
		durationMs: 1200,
	});
	client.emit({
		type: "tool_execution_end",
		toolCallId: "a",
		toolName: "bash",
		result: "y",
		isError: false,
		durationMs: 400,
	});

	const tools = subagent.lines.filter((line) => /^(⏺|✓|✗) bash/.test(line));
	assert.equal(tools.length, 2);
	assert.equal(tools[0], "✓ bash command=grep one PLAN.md (0.4s)");
	assert.equal(tools[1], "✗ bash command=grep two PLAN.md (1.2s)");
	// No separate bare outcome rows are left behind.
	assert.equal(
		subagent.lines.filter((line) => /^[✓✗] bash \(/.test(line)).length,
		0,
	);
});

test("an activity phase follows text streaming, tool runs and idle waiting", async () => {
	const { client, subagent } = await started();
	assert.equal(subagent.phase, "waiting");

	client.emit({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "hola" },
	});
	assert.equal(subagent.phase, "streaming");

	client.emit({
		type: "message_end",
		message: { role: "assistant", content: "hola" },
	});
	assert.equal(subagent.phase, "waiting");

	client.emit({
		type: "tool_execution_start",
		toolCallId: "t",
		toolName: "bash",
		args: { command: "true" },
	});
	assert.equal(subagent.phase, "tool");

	client.emit({
		type: "tool_execution_end",
		toolCallId: "t",
		toolName: "bash",
		result: "ok",
		isError: false,
	});
	assert.equal(subagent.phase, "waiting");
});
