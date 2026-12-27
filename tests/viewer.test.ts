import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	bodyRows,
	content,
	fakeSubagent,
	footerStart,
	isBlankRow,
	openHeadless,
	openOverlay,
	plain,
	renderRows,
} from "./harness.ts";

const WIDTH = 72;

test("empty overlay: message, gap and footer, with no title row and no gap above", async () => {
	const { component } = await openOverlay([]);
	const rows = renderRows(component, WIDTH);

	// top border, message, gap, footer, bottom border. The gap above the body belongs to the
	// header, and an empty list has none: the message sits right under the top border.
	assert.equal(rows.length, 5);
	assert.match(rows[0] ?? "", /^╭─+╮$/);
	assert.equal(content(rows[1] ?? ""), " No subagents in this session yet.");
	assert.ok(isBlankRow(rows[2] ?? ""));
	assert.equal(content(rows[3] ?? ""), " f fullscreen · q/x close");
	assert.match(rows[4] ?? "", /^╰─+╯$/);
});

test("empty overlay: every row spans the requested width", async () => {
	const { component } = await openOverlay([]);
	for (const width of [40, 60, 96, 120]) {
		const rows = component.render(width).map(plain);
		for (const row of rows) assert.equal(visibleWidth(row), width);
	}
});

test("empty overlay: q resolves with close", async () => {
	const overlay = await openOverlay([]);
	overlay.component.handleInput("q");
	assert.deepEqual(overlay.result, { action: "close", index: 0 });
});

test("list overlay: counts in the header, gaps around the body, footer last", async () => {
	const overlay = await openOverlay([
		fakeSubagent({
			id: "sa-7",
			label: "review parser",
			status: "done",
			model: "prov/model",
			tokens: 12_345,
		}),
		fakeSubagent({ id: "sa-8", label: "run tests" }),
	]);
	const rows = renderRows(overlay.component, WIDTH);

	assert.equal(content(rows[1] ?? ""), " 2 subagents · 1 running");
	assert.ok(isBlankRow(rows[2] ?? ""));
	const body = bodyRows(rows);
	assert.equal(body.length, 2);
	// Newest first: sa-8 closes the list, while the selection keeps pointing at sa-7.
	assert.ok(body[0]?.startsWith("  sa-8 · ◉ waiting · run tests"));
	assert.ok(body[1]?.startsWith("› sa-7 · ● done · review parser · "));
	assert.ok(body[1]?.endsWith(" · ↕12k · prov/model"));
	// The footer is contextual and may wrap, so read it as a block up to the bottom border.
	const footer = rows
		.slice(footerStart(rows), rows.length - 1)
		.map(content)
		.join(" ");
	assert.match(footer, /↑\/↓ select · → open · s follow-up · d delete/);
	assert.match(rows[rows.length - 1] ?? "", /^╰─+╯$/);
});

test("list overlay: a single agent reads in the singular", async () => {
	const overlay = await openOverlay([
		fakeSubagent({ id: "sa-1", label: "one", status: "done" }),
	]);
	const rows = renderRows(overlay.component, WIDTH);
	assert.equal(content(rows[1] ?? ""), " 1 subagent · 0 running");
});

test("list overlay: a long model name is truncated before the metrics", async () => {
	const overlay = await openOverlay([
		fakeSubagent({
			id: "sa-1",
			label: "inventory",
			model: "provider/very-long-model-name-that-would-eat-the-row",
			tokens: 88_200,
		}),
	]);
	const row = bodyRows(renderRows(overlay.component, WIDTH))[0] ?? "";

	// Duration and the compact token badge survive; the model takes the ellipsis.
	assert.match(row, /\d+(\.\d+)?s · ↕88k · provider\/very-long/);
	// The row is cut inside the model name, never before it.
	assert.ok(row.includes("↕88k"));
	assert.ok(!row.includes("would-eat-the-row"));
	// Layout truncation uses the same single-glyph ellipsis as oneLine, never ASCII "...".
	assert.ok(row.includes("…"));
	assert.ok(!row.includes("..."));
});

test("list overlay: a long label marquees instead of truncating, keeping the metrics visible", async () => {
	const longLabel = "review the parser and every lexer edge case in detail";
	const overlay = await openOverlay([
		fakeSubagent({ id: "sa-1", label: longLabel, tokens: 12_345 }),
	]);
	const row = bodyRows(renderRows(overlay.component, WIDTH))[0] ?? "";
	// Wide label: it slides through its slot instead of ending in a tail cut, and the
	// duration, tokens and model that follow it stay on the row.
	assert.ok(row.includes("…"));
	assert.ok(row.includes("↕12k"));
	assert.ok(!row.includes("→ "));
	const window = row.slice(row.indexOf(" · ", row.indexOf(" · ") + 3) + 3);
	const shown = window.slice(0, window.indexOf(" · "));
	const body = shown.replace(/^…/, "").replace(/…$/, "");
	assert.ok(longLabel.includes(body), `${body} is not a slice of the label`);
});

test("list overlay: running rows show the activity phase, streaming coloured green", async () => {
	for (const phase of ["streaming", "tool", "waiting"] as const) {
		const overlay = await openOverlay([
			fakeSubagent({ id: "sa-1", status: "running", phase }),
		]);
		const body = bodyRows(renderRows(overlay.component, WIDTH))[0] ?? "";
		assert.ok(body.includes(`◉ ${phase}`), body);
		assert.ok(!body.includes("◉ running"));
	}
	const done = await openOverlay([
		fakeSubagent({ id: "sa-2", status: "done" }),
	]);
	const body = bodyRows(renderRows(done.component, WIDTH))[0] ?? "";
	assert.ok(body.includes("● done"));
});

test("list overlay: scrolling keeps the selection inside the visible window", async () => {
	const agents = Array.from({ length: 20 }, (_, i) =>
		fakeSubagent({ id: `sa-${i + 1}`, status: i === 0 ? "running" : "done" }),
	);
	const overlay = await openOverlay(agents);
	for (let i = 0; i < 14; i++) overlay.component.handleInput("\u001b[B");

	const body = bodyRows(renderRows(overlay.component, WIDTH));
	assert.equal(body.length, 14);
	// Newest first: the window ends on the oldest agent, which is the one still selected.
	assert.ok(body[0]?.includes("sa-14"));
	assert.ok(body[13]?.startsWith("›"));
	assert.match(body[13] ?? "", /› sa-1 ·/);
});

test("list overlay: the newest subagent leads, the selection follows its agent", async () => {
	const agents = [
		fakeSubagent({ id: "sa-1", status: "done" }),
		fakeSubagent({ id: "sa-2", status: "done" }),
		fakeSubagent({ id: "sa-3", label: "newest", status: "running" }),
	];
	// Start on the oldest: the row order must not drag the selection with it.
	const overlay = await openOverlay(agents, 0);
	const body = bodyRows(renderRows(overlay.component, WIDTH));

	assert.deepEqual(
		body.map((row) => /sa-\d/.exec(row)?.[0]),
		["sa-3", "sa-2", "sa-1"],
	);
	assert.ok(
		body[2]?.startsWith("› sa-1"),
		"sa-1 stays selected on the last row",
	);

	// The action reports the agent's index, not its row.
	overlay.component.handleInput("q");
	assert.deepEqual(overlay.result, { action: "close", index: 0 });
});

test("list overlay: opening on the newest agent selects the top row", async () => {
	const agents = [
		fakeSubagent({ id: "sa-1", status: "done" }),
		fakeSubagent({ id: "sa-2", status: "running" }),
	];
	// The extension opens with the last appended agent (the newest), which leads the rows.
	const overlay = await openOverlay(agents, agents.length - 1);
	const body = bodyRows(renderRows(overlay.component, WIDTH));

	assert.deepEqual(
		body.map((row) => /sa-\d/.exec(row)?.[0]),
		["sa-2", "sa-1"],
	);
	assert.ok(body[0]?.startsWith("› sa-2"), "the newest agent is selected");
});

test("list overlay: an agent started while it is open shows up without losing the selection", async () => {
	const agents = [
		fakeSubagent({ id: "sa-1", label: "first", status: "running" }),
	];
	const overlay = await openOverlay(agents, 0);
	assert.equal(bodyRows(renderRows(overlay.component, WIDTH)).length, 1);

	// The parent starts another subagent; the extension tells the overlay the list changed.
	agents.push(fakeSubagent({ id: "sa-2", label: "second", status: "running" }));
	overlay.listChanged();

	const body = bodyRows(renderRows(overlay.component, WIDTH));
	assert.deepEqual(
		body.map((row) => /sa-\d/.exec(row)?.[0]),
		["sa-2", "sa-1"],
	);
	// sa-1 was on the first row and is now on the second: the selection moves with it.
	assert.ok(body[1]?.startsWith("› sa-1"), body.join("\n"));

	// Dropping one keeps the overlay consistent too, and dispose releases the subscription.
	agents.splice(1, 1);
	overlay.listChanged();
	assert.equal(bodyRows(renderRows(overlay.component, WIDTH)).length, 1);
	assert.equal(overlay.listWatchers, 1);
	overlay.component.dispose();
	assert.equal(overlay.listWatchers, 0);
});

test("detail overlay: header, gap, transcript tail, gap and footer", async () => {
	const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
	const overlay = await openOverlay([
		fakeSubagent({
			id: "sa-9",
			label: "long run",
			model: "prov/model",
			tokens: 12_345,
			lines,
			partial: "still going",
		}),
	]);
	overlay.component.handleInput("\r");
	const rows = renderRows(overlay.component, WIDTH);
	const display = [...lines, "still going"];

	const header = content(rows[1] ?? "");
	// Same shape as a list row: id, then the icon glued to the status, then the label.
	assert.ok(header.startsWith(" sa-9 · ◉ waiting · long run · "));
	assert.ok(header.endsWith(" · ↕12k · prov/model"));
	assert.ok(isBlankRow(rows[2] ?? ""));

	const body = bodyRows(rows);
	assert.ok(body.length > 0);
	assert.deepEqual(
		body,
		display.slice(-body.length).map((line) => ` ${line}`),
	);
	assert.ok(isBlankRow(rows[footerStart(rows) - 1] ?? ""));

	const footer = rows.slice(footerStart(rows), -1).map(content).join(" ");
	assert.ok(footer.startsWith(" ← back"));
	assert.ok(footer.includes(`-${display.length}/${display.length}`));
});

test("detail overlay: g jumps to the top and G back to the bottom", async () => {
	const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
	const overlay = await openOverlay([
		fakeSubagent({ id: "sa-9", label: "long run", lines }),
	]);
	overlay.component.handleInput("\r");

	overlay.component.handleInput("g");
	const atTop = bodyRows(renderRows(overlay.component, WIDTH));
	assert.equal(atTop[0], " line 1");
	assert.deepEqual(
		atTop,
		lines.slice(0, atTop.length).map((line) => ` ${line}`),
	);

	overlay.component.handleInput("G");
	const atBottom = bodyRows(renderRows(overlay.component, WIDTH));
	assert.equal(atBottom.at(-1), " line 50");
});

test("detail overlay: q closes, s sends, D kills and ← returns to the list", async () => {
	const single = [fakeSubagent({ id: "sa-1", label: "one" })];

	const closed = await openOverlay(single);
	closed.component.handleInput("\r");
	closed.component.handleInput("q");
	assert.deepEqual(closed.result, { action: "close", index: 0 });

	const sent = await openOverlay(single);
	sent.component.handleInput("\r");
	sent.component.handleInput("s");
	assert.deepEqual(sent.result, { action: "send", index: 0 });

	let kills = 0;
	const killed = await openOverlay([
		fakeSubagent({ id: "sa-1", label: "one", onKill: () => (kills += 1) }),
	]);
	killed.component.handleInput("\r");
	killed.component.handleInput("D");
	await Promise.resolve();
	assert.equal(kills, 1);
	// Kill keeps the entry: the overlay stays open instead of resolving.
	assert.equal(killed.result, undefined);

	const back = await openOverlay(single);
	back.component.handleInput("\r");
	back.component.handleInput("\u001b[D");
	assert.equal(
		content(renderRows(back.component, WIDTH)[1] ?? ""),
		" 1 subagent · 1 running",
	);
});

test("detail overlay: 'd' turns into delete once the turn is over", async () => {
	const stopped = await openOverlay([
		fakeSubagent({ id: "sa-1", status: "stopped" }),
	]);
	stopped.component.handleInput("\r");
	stopped.component.handleInput("d");
	assert.deepEqual(stopped.result, { action: "delete", index: 0 });

	const killed = await openOverlay([
		fakeSubagent({ id: "sa-2", status: "killed" }),
	]);
	killed.component.handleInput("\r");
	killed.component.handleInput("d");
	assert.deepEqual(killed.result, { action: "delete", index: 0 });

	// A finished turn is deletable too: delete disposes the process, so nothing has to die first.
	const done = await openOverlay([
		fakeSubagent({ id: "sa-3", status: "done" }),
	]);
	done.component.handleInput("\r");
	done.component.handleInput("d");
	assert.deepEqual(done.result, { action: "delete", index: 0 });
});

test("list overlay: the footer is contextual and the keys act on the selection", async () => {
	const stopped = await openOverlay([
		fakeSubagent({ id: "sa-1", status: "stopped" }),
	]);
	const footer = renderRows(stopped.component, WIDTH).map(content).join(" ");
	assert.match(footer, /↑\/↓ select · → open · s follow-up · d delete/);

	// No need to open the detail view: `d` deletes the selected stopped entry from the list.
	stopped.component.handleInput("d");
	assert.deepEqual(stopped.result, { action: "delete", index: 0 });

	let stops = 0;
	const running = await openOverlay([
		fakeSubagent({ id: "sa-2", onStop: () => (stops += 1) }),
	]);
	running.component.handleInput("d");
	await Promise.resolve();
	assert.equal(stops, 1);
	assert.equal(running.result, undefined);
});

test("overlay: only done, stopped or killed entries offer delete", async () => {
	for (const status of [
		"running",
		"done",
		"stopped",
		"killed",
		"error",
	] as const) {
		const overlay = await openOverlay([fakeSubagent({ id: "sa-1", status })]);
		const footer = renderRows(overlay.component, WIDTH).map(content).join(" ");
		const deletable =
			status === "done" || status === "stopped" || status === "killed";
		assert.equal(
			footer.includes("d delete"),
			deletable,
			`${status} should ${deletable ? "" : "not "}offer delete`,
		);
	}

	// An errored entry has nothing to stop and nothing to delete: it stays put with a notice.
	const errored = await openOverlay([
		fakeSubagent({ id: "sa-9", status: "error" }),
	]);
	errored.component.handleInput("d");
	assert.equal(errored.result, undefined);
	const notice = renderRows(errored.component, WIDTH)
		.map(content)
		.find((row) =>
			row.includes("only done, stopped or killed entries can be deleted"),
		);
	assert.ok(notice);
});

test("detail overlay: 'd' stops a running agent and nothing else", async () => {
	let stops = 0;
	const onStop = () => {
		stops += 1;
	};

	const running = await openOverlay([fakeSubagent({ id: "sa-1", onStop })]);
	running.component.handleInput("\r");
	running.component.handleInput("d");
	await Promise.resolve();
	assert.equal(stops, 1);

	const done = await openOverlay([
		fakeSubagent({ id: "sa-2", status: "done", onStop }),
	]);
	done.component.handleInput("\r");
	done.component.handleInput("d");
	await Promise.resolve();
	assert.equal(stops, 1);
});

test("detail overlay: 'a' stops every running agent and keeps the overlay open", async () => {
	let stops = 0;
	const onStop = () => {
		stops += 1;
	};
	const overlay = await openOverlay([
		fakeSubagent({ id: "sa-1", onStop }),
		fakeSubagent({ id: "sa-2", onStop }),
		fakeSubagent({ id: "sa-3", status: "done", onStop }),
	]);
	overlay.component.handleInput("\r");
	overlay.component.handleInput("a");
	await Promise.resolve();
	assert.equal(stops, 2);
	assert.equal(overlay.result, undefined);
});

test("fullscreen: a small terminal is refused and reports why in the body", async () => {
	const overlay = await openOverlay([fakeSubagent({ id: "sa-1" })], 0, {
		rows: 24,
		columns: 80,
	});
	overlay.component.handleInput("f");

	const rows = renderRows(overlay.component, WIDTH);
	const notice = rows
		.map(content)
		.find((row) => row.includes("Terminal too small for fullscreen"));
	assert.ok(notice);
	assert.ok(notice.includes("102x41"));
});

test("fullscreen: a big terminal re-presents the overlay full width", async () => {
	const overlay = await openOverlay([fakeSubagent({ id: "sa-1" })], 0, {
		rows: 60,
		columns: 200,
	});
	assert.equal(overlay.overlayOptions.length, 0);

	overlay.component.handleInput("f");

	assert.equal(overlay.overlayOptions.length, 1);
	const options = overlay.overlayOptions[0] as {
		width?: unknown;
		anchor?: unknown;
	};
	assert.equal(options.width, "100%");
	assert.equal(options.anchor, "top-left");
});

test("headless: no subagents notifies and closes", async () => {
	const { result, notices } = await openHeadless([]);
	assert.deepEqual(result, { action: "close", index: 0 });
	assert.deepEqual(notices, [
		{ message: "No subagents in this session yet.", level: "info" },
	]);
});

test("headless: the transcript is notified as plain text", async () => {
	const agent = fakeSubagent({
		id: "sa-3",
		label: "check docs",
		status: "done",
		model: "prov/model",
		lines: ["first line", "second line"],
	});
	const { result, notices } = await openHeadless([agent], 0, "json");

	assert.deepEqual(result, { action: "close", index: 0 });
	assert.equal(notices.length, 1);
	const message = notices[0]?.message ?? "";
	// Same field order as the overlay: id, status, label, then the metrics.
	assert.ok(message.startsWith("sa-3 · done · check docs · 5.0s · prov/model"));
	assert.ok(message.includes("first line"));
	assert.ok(message.includes("second line"));
	assert.equal(notices[0]?.level, "info");
});

// Control characters are built from code points so this source stays readable.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CR = String.fromCharCode(13);

test("detail overlay: a guest console log cannot break the frame", async () => {
	// What a QEMU serial log carries: SGR colours, a cursor hide, a window title and a bare CR.
	const lines = [
		`${ESC}[0;1;39m[ OK ]${ESC}[0m Started Load Kernel Modules`,
		`a${CR}b`,
		`${ESC}]0;owned${BEL} hidden`,
	];
	const overlay = await openOverlay([fakeSubagent({ id: "sa-1", lines })]);
	overlay.component.handleInput("\r");

	const rendered = overlay.component.render(WIDTH);
	for (const row of rendered) assert.equal(visibleWidth(row), WIDTH);
	// The colours of the log are kept: they are styling, not a cursor command.
	assert.equal(
		content(plain(rendered[3] ?? "")),
		" [ OK ] Started Load Kernel Modules",
	);
	// Everything else is a visible picture, never something the terminal acts on.
	assert.deepEqual(
		rendered.slice(3, 6).map((row) => content(plain(row))),
		[" [ OK ] Started Load Kernel Modules", " a␍b", " ␛]0;owned␇ hidden"],
	);
});

test("detail overlay: a stored chunk with line breaks is one row per line", async () => {
	// `record()` keeps whatever the child emitted, so a chunk can hold several rows: the box draws
	// one array entry per row, and a newline inside one would break the frame apart.
	const overlay = await openOverlay([
		fakeSubagent({
			id: "sa-1",
			lines: ["boot\nkernel", "one row"],
			partial: "tail\nlast",
		}),
	]);
	overlay.component.handleInput("\r");
	assert.deepEqual(bodyRows(renderRows(overlay.component, WIDTH)), [
		" boot",
		" kernel",
		" one row",
		" tail",
		" last",
	]);

	// The truncate view draws the same rows: the flattening is not a property of the wrap mode.
	overlay.component.handleInput("w");
	const truncated = overlay.component.render(WIDTH);
	for (const row of truncated) assert.equal(visibleWidth(row), WIDTH);
	assert.deepEqual(bodyRows(truncated.map(plain)), [
		" boot",
		" kernel",
		" one row",
		" tail",
		" last",
	]);
});

test("detail overlay: wrap on shows the full entry; wrap off clips it to one row with …", async () => {
	const entry = `⏺ tool ${"blablabla ".repeat(80).trim()}`;
	const overlay = await openOverlay([
		fakeSubagent({ id: "sa-1", lines: [entry] }),
	]);
	overlay.component.handleInput("\r");

	// Wrap is on by default: the entry spans several rows and is never cut, so no ellipsis.
	const wrapped = bodyRows(renderRows(overlay.component, WIDTH));
	assert.ok(wrapped.length > 1, wrapped.join("\n"));
	assert.ok(wrapped.every((row) => !row.endsWith("…")));
	assert.equal(
		wrapped.join(" ").replace(/\s+/g, " ").trim(),
		entry.replace(/\s+/g, " ").trim(),
	);

	// Wrap off: the same entry is a single row clipped at the border with the unified ellipsis.
	overlay.component.handleInput("w");
	const clipped = bodyRows(renderRows(overlay.component, WIDTH)).filter(
		Boolean,
	);
	assert.equal(clipped.length, 1);
	assert.ok(clipped[0]?.endsWith("…"), clipped[0]);
});

test("list overlay: a label cannot inject a control sequence", async () => {
	const overlay = await openOverlay([
		fakeSubagent({ id: "sa-1", label: `evil${ESC}[2J`, status: "done" }),
	]);
	const rows = renderRows(overlay.component, WIDTH);
	for (const row of rows) assert.equal(visibleWidth(row), WIDTH);
	const row = bodyRows(rows)[0] ?? "";
	assert.ok(row.includes("evil␛[2J"), row);
	assert.ok(!row.includes(`${ESC}[2J`), row);
});

test("headless: the notified transcript is sanitised too", async () => {
	const agent = fakeSubagent({
		id: "sa-1",
		lines: [`${ESC}[2Jboot`, `10%${CR}50%`],
	});
	const { notices } = await openHeadless([agent]);
	const message = notices[0]?.message ?? "";

	assert.ok(message.includes("␛[2Jboot"), message);
	assert.ok(message.includes("10%␍50%"), message);
	assert.ok(!message.includes(ESC), message);
});
