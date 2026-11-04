/**
 * Extension configuration, following the Pi extension-config pattern:
 * `<agent dir>/extensions/pi-subagent.json` for the global file and
 * `<cwd>/.pi/pi-subagent.json` for the project override, plus `PI_SUBAGENT_*`
 * environment variables. The environment wins over the files.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_TURN_TIMEOUT_MS,
	MAX_RUNNING_SUBAGENTS,
	MAX_SUBAGENTS,
} from "./subagent.ts";

/** Config file name this extension reads. */
export const PI_SUBAGENT_CONFIG_FILE_NAME = "pi-subagent.json";

export interface PiSubagentConfig {
	/** Where children keep their own session files. */
	readonly sessionDir: string;
	/** How many finished subagents stay listed for inspection. */
	readonly maxRetained: number;
	/** Admission cap for concurrent subagents. */
	readonly maxRunning: number;
	/** Per-turn watchdog: a turn still running after this is aborted. */
	readonly timeoutSeconds: number;
}

interface ConfigFile {
	readonly sessionDir?: string;
	readonly maxRetained?: number;
	readonly maxRunning?: number;
	readonly timeoutSeconds?: number;
}

const CONFIG_KEYS = [
	"sessionDir",
	"maxRetained",
	"maxRunning",
	"timeoutSeconds",
] as const;

/** Default session directory: the PI agent directory plus `subagent-sessions`. */
export function defaultSessionDir(agentDir: string = getAgentDir()): string {
	return join(agentDir, "subagent-sessions");
}

function configError(file: string, reason: string): never {
	throw new Error(`pi_subagent_config_invalid: ${file} ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfigFile(file: string): ConfigFile | undefined {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		configError(
			file,
			`is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isRecord(parsed)) configError(file, "must contain a JSON object");
	const unknown = Object.keys(parsed).filter(
		(key) => !(CONFIG_KEYS as readonly string[]).includes(key),
	);
	if (unknown.length > 0)
		configError(file, `contains unknown keys: ${unknown.join(", ")}`);
	const { sessionDir, maxRetained, maxRunning, timeoutSeconds } = parsed;
	if (sessionDir !== undefined && typeof sessionDir !== "string")
		configError(file, "has a non-string sessionDir");
	for (const [key, value] of Object.entries({
		maxRetained,
		maxRunning,
		timeoutSeconds,
	})) {
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
			configError(file, `has an invalid ${key}: expected a positive integer`);
	}
	return parsed as ConfigFile;
}

function resolveSessionDir(raw: string, configFileDir: string): string {
	const expanded =
		raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
	return isAbsolute(expanded) ? expanded : resolve(configFileDir, expanded);
}

function positiveIntEnv(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1)
		throw new Error(
			`pi_subagent_config_invalid: ${name} must be a positive integer (got ${raw})`,
		);
	return value;
}

/**
 * Resolve the effective configuration. Files are read lowest-precedence first
 * (global, then project); environment variables override both.
 */
export function resolveSubagentConfig(
	cwd: string,
	options: { agentDir?: string; env?: NodeJS.ProcessEnv } = {},
): PiSubagentConfig {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const files: Array<{ file: string; dir: string }> = [
		{
			file: join(agentDir, "extensions", PI_SUBAGENT_CONFIG_FILE_NAME),
			dir: agentDir,
		},
		{
			file: join(cwd, CONFIG_DIR_NAME, PI_SUBAGENT_CONFIG_FILE_NAME),
			dir: cwd,
		},
	];

	const fromFiles: {
		sessionDir?: string;
		maxRetained?: number;
		maxRunning?: number;
		timeoutSeconds?: number;
	} = {};
	for (const { file, dir } of files) {
		const parsed = readConfigFile(file);
		if (parsed === undefined) continue;
		if (parsed.sessionDir !== undefined)
			fromFiles.sessionDir = resolveSessionDir(parsed.sessionDir, dir);
		if (parsed.maxRetained !== undefined)
			fromFiles.maxRetained = parsed.maxRetained;
		if (parsed.maxRunning !== undefined)
			fromFiles.maxRunning = parsed.maxRunning;
		if (parsed.timeoutSeconds !== undefined)
			fromFiles.timeoutSeconds = parsed.timeoutSeconds;
	}

	const sessionDirEnv = env.PI_SUBAGENT_SESSION_DIR?.trim();
	return Object.freeze({
		sessionDir:
			sessionDirEnv || fromFiles.sessionDir || defaultSessionDir(agentDir),
		// Each env var overrides the file value it falls back to.
		maxRetained: positiveIntEnv(
			env,
			"PI_SUBAGENT_MAX_RETAINED",
			fromFiles.maxRetained ?? MAX_SUBAGENTS,
		),
		maxRunning: positiveIntEnv(
			env,
			"PI_SUBAGENT_MAX_RUNNING",
			fromFiles.maxRunning ?? MAX_RUNNING_SUBAGENTS,
		),
		timeoutSeconds: positiveIntEnv(
			env,
			"PI_SUBAGENT_TIMEOUT_SECONDS",
			fromFiles.timeoutSeconds ?? Math.round(DEFAULT_TURN_TIMEOUT_MS / 1000),
		),
	});
}
