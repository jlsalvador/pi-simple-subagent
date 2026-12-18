import assert from "node:assert/strict";
import test from "node:test";
import {
	firstWords,
	flatLine,
	formatDuration,
	formatTokens,
	oneLine,
	textOf,
} from "../src/subagent.ts";

test("textOf: string content, text blocks and anything else", () => {
	assert.equal(textOf({ content: "plain" }), "plain");
	assert.equal(
		textOf({
			content: [
				{ type: "text", text: "first" },
				{ type: "toolCall", text: "ignored" },
				{ type: "text", text: "second" },
			],
		}),
		"first\nsecond",
	);
	assert.equal(textOf({ content: [{ type: "toolCall" }] }), "");
	assert.equal(textOf({ content: 42 }), "");
	assert.equal(textOf({}), "");
});

test("oneLine: collapses whitespace, trims and ellipsizes", () => {
	assert.equal(oneLine("  a\n\t b   c  ", 20), "a b c");
	assert.equal(oneLine("abcdef", 6), "abcdef");
	assert.equal(oneLine("abcdef", 4), "abc…");
	assert.equal(oneLine("xx", 1), "…");
});

test("flatLine: collapses whitespace without truncating", () => {
	assert.equal(flatLine("  a\n\t b   c  "), "a b c");
	const long = "x".repeat(600);
	assert.equal(flatLine(long), long);
});

test("firstWords: takes the leading words and caps the length", () => {
	assert.equal(
		firstWords("one two three four five six seven eight"),
		"one two three four five six",
	);
	assert.equal(firstWords("hi", 3), "hi");
	assert.equal(firstWords("  "), "");
	const long = firstWords("a".repeat(100));
	assert.equal(long.length, 40);
	assert.ok(long.endsWith("…"));
});

test("formatTokens: plain below a thousand, one-decimal k above", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1000), "1.0k");
	assert.equal(formatTokens(12_345), "12.3k");
});

test("formatDuration: seconds under a minute, minutes and seconds above", () => {
	assert.equal(formatDuration(0), "0.0s");
	assert.equal(formatDuration(1500), "1.5s");
	assert.equal(formatDuration(60_000), "1m0s");
	assert.equal(formatDuration(65_000), "1m5s");
	assert.equal(formatDuration(90_000), "1m30s");
});
