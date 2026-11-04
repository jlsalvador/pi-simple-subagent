import assert from "node:assert/strict";
import test from "node:test";
import { Subagent } from "../src/subagent.ts";
import { FakeRpcClient } from "./harness.ts";

async function started(options: { abortFallbackMs?: number } = {}) {
	const client = new FakeRpcClient();
	const subagent = new Subagent(
		{ prompt: "do the thing", label: "thing" },
		{ createClient: () => client, abortFallbackMs: options.abortFallbackMs },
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

test("the abort fallback does not close a follow-up turn started meanwhile", async () => {
	const { client, subagent } = await started({ abortFallbackMs: 20 });

	await subagent.abort();
	client.settle(true);
	assert.equal(subagent.status, "aborted");

	// The follow-up opens a new turn while the abort's fallback timer is still armed.
	await subagent.send("one more thing");
	await new Promise((resolve) => setTimeout(resolve, 50));

	// Only agent_settled may close the new turn; the stale timer must not.
	assert.equal(subagent.status, "running");
});

test("a rejected follow-up rolls the status back instead of leaving a phantom turn", async () => {
	const { client, subagent } = await started();
	client.settle();
	assert.equal(subagent.status, "done");

	client.promptError = new Error("channel closed");
	await assert.rejects(() => subagent.send("again"), /channel closed/);

	assert.equal(subagent.status, "done");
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
