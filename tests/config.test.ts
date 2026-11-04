import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolveSubagentConfig } from "../src/config.ts";

const roots: string[] = [];

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-config-"));
	roots.push(dir);
	return dir;
}

after(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function writeConfig(file: string, value: unknown): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify(value));
}

function layout() {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	return {
		agentDir,
		cwd,
		globalFile: join(agentDir, "extensions", "pi-subagent.json"),
		projectFile: join(cwd, ".pi", "pi-subagent.json"),
	};
}

test("config: defaults when no file or env is present", () => {
	const { agentDir, cwd } = layout();
	const config = resolveSubagentConfig(cwd, { agentDir, env: {} });

	assert.equal(config.sessionDir, join(agentDir, "subagent-sessions"));
	assert.equal(config.maxRetained, 20);
	assert.equal(config.maxRunning, 8);
	assert.equal(config.timeoutSeconds, 1_800);
});

test("config: project keys override global ones", () => {
	const { agentDir, cwd, globalFile, projectFile } = layout();
	writeConfig(globalFile, { maxRunning: 3, sessionDir: "sessions" });
	writeConfig(projectFile, { maxRunning: 5, timeoutSeconds: 60 });

	const config = resolveSubagentConfig(cwd, { agentDir, env: {} });

	assert.equal(config.maxRunning, 5);
	assert.equal(config.timeoutSeconds, 60);
	// A relative sessionDir resolves against the file that declares it.
	assert.equal(config.sessionDir, join(agentDir, "sessions"));
});

test("config: environment variables win over the files", () => {
	const { agentDir, cwd, projectFile } = layout();
	writeConfig(projectFile, { maxRunning: 5, maxRetained: 30 });

	const config = resolveSubagentConfig(cwd, {
		agentDir,
		env: {
			PI_SUBAGENT_MAX_RUNNING: "2",
			PI_SUBAGENT_MAX_RETAINED: "7",
			PI_SUBAGENT_TIMEOUT_SECONDS: "90",
			PI_SUBAGENT_SESSION_DIR: "/tmp/elsewhere",
		},
	});

	assert.equal(config.maxRunning, 2);
	assert.equal(config.maxRetained, 7);
	assert.equal(config.timeoutSeconds, 90);
	assert.equal(config.sessionDir, "/tmp/elsewhere");
});

test("config: an unknown key is a hard error", () => {
	const { agentDir, cwd, projectFile } = layout();
	writeConfig(projectFile, { maxRunning: 1, nope: true });

	assert.throws(
		() => resolveSubagentConfig(cwd, { agentDir, env: {} }),
		/pi_subagent_config_invalid: .*unknown keys: nope/,
	);
});

test("config: a non-numeric knob is a hard error", () => {
	const { agentDir, cwd, projectFile } = layout();
	writeConfig(projectFile, { maxRunning: "many" });

	assert.throws(
		() => resolveSubagentConfig(cwd, { agentDir, env: {} }),
		/pi_subagent_config_invalid: .*invalid maxRunning/,
	);
});

test("config: an invalid environment override is a hard error", () => {
	const { agentDir, cwd } = layout();

	assert.throws(
		() =>
			resolveSubagentConfig(cwd, {
				agentDir,
				env: { PI_SUBAGENT_MAX_RUNNING: "0" },
			}),
		/PI_SUBAGENT_MAX_RUNNING must be a positive integer/,
	);
});
