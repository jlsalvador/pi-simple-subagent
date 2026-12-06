#!/usr/bin/env node
// Loads the extension in a real `pi --mode rpc` child and checks that it loads and
// registers /subagents. No model call, no tokens.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const local = fileURLToPath(
	new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
		import.meta.url,
	),
);
const cli =
	process.env.PI_CLI_PATH ||
	(existsSync(local) ? local : execFileSync("which", ["pi"]).toString().trim());

const child = spawn(
	"node",
	[cli, "--mode", "rpc", "--no-session", "-ne", "-e", repo],
	{
		cwd: repo,
		stdio: ["pipe", "pipe", "pipe"],
	},
);

let buffer = "";
let stderr = "";
child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

function request(command, timeoutMs = 20_000) {
	return new Promise((resolve) => {
		const id = `check-${Math.random().toString(36).slice(2)}`;
		const timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
		const onData = (chunk) => {
			buffer += chunk.toString("utf8");
			let index;
			// biome-ignore lint/suspicious/noAssignInExpressions: streaming line-split idiom
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index).replace(/\r$/, "");
				buffer = buffer.slice(index + 1);
				if (!line.trim()) continue;
				let record;
				try {
					record = JSON.parse(line);
				} catch {
					continue;
				}
				if (record.type === "response" && record.id === id) {
					clearTimeout(timer);
					child.stdout.off("data", onData);
					resolve(record);
				}
			}
		};
		child.stdout.on("data", onData);
		child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
	});
}

const commands = await request({ type: "get_commands" });
const names = (commands.data?.commands ?? []).map(
	(command) => command.name ?? command.invocationName,
);

child.stdin.end();
setTimeout(() => child.kill("SIGKILL"), 2_000).unref();

if (stderr.trim()) console.log("stderr:", stderr.trim());
if (commands.timeout) {
	console.error("FAIL: no response from pi (timeout)");
	process.exit(1);
}
if (!names.includes("subagents")) {
	console.error(
		`FAIL: /subagents not registered. Commands: ${names.join(", ")}`,
	);
	process.exit(1);
}
console.log("OK: extension loaded, /subagents registered");
