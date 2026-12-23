// Suppress the "Update Available" banner — version management is handled externally.
process.env.PI_SKIP_VERSION_CHECK = "1";

// Node ≥ 22.19 required by the pi agent packages (@earendil-works/pi-*).
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
	console.error(`neuroloop requires Node.js >= 22.19 (running ${process.version})`);
	process.exit(1);
}

/**
 * main.ts — NeuroLoop agent entry point.
 *
 * Builds a pi agent session with:
 * - agentDir: ~/.neuroloop  (sessions, auth, settings, models)
 * - ./skills/* + METRICS.md injected as individual skills
 * - neuroloopExtension factory (neuroskill status hook, custom tools)
 * - All built-in pi providers available (Anthropic, OpenAI, Gemini, …)
 * - Skill app local LLM auto-discovered (port 18444, OpenAI-compatible /v1/*)
 * - All Ollama models auto-discovered; gpt-oss:20b always present as default
 * - Full interactive TUI via InteractiveMode
 *
 * Model selection priority (handled by findInitialModel inside createAgentSession):
 *   1. Model saved in session history
 *   2. Default from ~/.neuroloop/settings.json
 *   3. First built-in provider with a valid API key / OAuth token
 *   4. Skill app local LLM (skill-llm provider — auto-discovered on port 18444)
 *   5. First Ollama model (gpt-oss:20b when no other Ollama model listed first)
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
	createAgentSession,
	createAgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	DefaultResourceLoader,
	InteractiveMode,
	ModelRuntime,
	createSyntheticSourceInfo,
	SessionManager,
	SettingsManager,
	type Skill,
} from "@earendil-works/pi-coding-agent";

import { neuroloopExtension, setModelRuntime } from "./neuroloop.ts";
import { getAgentSkillsDir, syncSkillsFromGitHub } from "./skills-sync.ts";
import { refreshRuntimeVersions } from "./runtime-updates.ts";
import { autoBootSkillLlmIfConfigured, registerSkillLlmProvider } from "./skill-llm.ts";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const MAIN_FILE = fileURLToPath(import.meta.url);
const SRC_DIR = dirname(MAIN_FILE);
const NEUROLOOP_DIR = join(SRC_DIR, "..");
const AGENT_DIR = join(homedir(), ".neuroloop");
const AGENT_SKILLS_DIR = getAgentSkillsDir();
const SKILLS_DIR = join(NEUROLOOP_DIR, "skills");
const SKILLS_SCAN_DIRS = [AGENT_SKILLS_DIR, SKILLS_DIR];
const METRICS_MD_PATH = join(NEUROLOOP_DIR, "METRICS.md");
const LOCAL_NEUROLOOP_VERSION =
	(JSON.parse(readFileSync(join(NEUROLOOP_DIR, "package.json"), "utf8")) as { version: string }).version;

// Keep npm runtime bits fresh (neuroloop + local neuroskill CLI).
const runtime = await refreshRuntimeVersions(LOCAL_NEUROLOOP_VERSION);
if (runtime.neuroloop.npmLatest) {
	const badge = runtime.neuroloop.upToDate ? "up-to-date" : "update available";
	console.log(`neuroloop: v${runtime.neuroloop.local} (npm latest: v${runtime.neuroloop.npmLatest}, ${badge})`);
}
if (runtime.neuroloop.updated) {
	console.log("neuroloop: updated globally from npm.");
} else if (runtime.neuroloop.updateError) {
	console.warn(`neuroloop: global update failed (${runtime.neuroloop.updateError})`);
}
if (runtime.neuroskill.npmLatest) {
	console.log(
		`neuroskill: local ${runtime.neuroskill.localInstalled ?? "none"} (npm latest: ${runtime.neuroskill.npmLatest})`,
	);
	if (runtime.neuroskill.installedNow) {
		console.log("neuroskill: local runtime CLI updated.");
	}
	if (runtime.neuroskill.installError) {
		console.warn(`neuroskill: local install failed (${runtime.neuroskill.installError})`);
	}
}

// Pull latest skills before loading resources so they are available immediately.
const skillsSync = await syncSkillsFromGitHub();
process.env.NEUROLOOP_SKILLS_SYNC_STATUS = skillsSync.message;
process.env.NEUROLOOP_SKILLS_SYNC_OK = skillsSync.ok ? "1" : "0";
process.env.NEUROLOOP_SKILLS_SYNC_UPDATED = skillsSync.updated ? "1" : "0";
console.log(`skills: ${skillsSync.message}`);
if (!skillsSync.ok && skillsSync.error) {
	console.warn(`skills: ${skillsSync.error}`);
}

// ---------------------------------------------------------------------------
// Auth, models, settings — all stored under ~/.neuroloop
// ---------------------------------------------------------------------------

const modelRuntime = await ModelRuntime.create({
	authPath: join(AGENT_DIR, "auth.json"),
	modelsPath: join(AGENT_DIR, "models.json"),
});
const settingsManager = SettingsManager.create(process.cwd(), AGENT_DIR);
// The /key command stores and removes API keys through the runtime.
setModelRuntime(modelRuntime);

// ---------------------------------------------------------------------------
// Skill LLM — optional boot (remote/local/auto) + provider registration.
// ---------------------------------------------------------------------------

await autoBootSkillLlmIfConfigured();
await registerSkillLlmProvider(modelRuntime);

// ---------------------------------------------------------------------------
// Ollama — auto-discover all available models, always include gpt-oss:20b.
// Must happen before createAgentSession so the models participate in the
// initial model-selection step (findInitialModel).
// ---------------------------------------------------------------------------

const DEFAULT_OLLAMA_MODEL = "gpt-oss:20b";

/** Build a model entry for registerProvider from a name + optional param-size tag. */
function ollamaModelEntry(id: string, paramSize = "") {
	const bigModel = /\b(70b|72b|110b|180b)\b/i.test(paramSize);
	return {
		id,
		name: paramSize ? `${id} (${paramSize})` : id,
		reasoning: false,
		input: ["text"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: bigModel ? 65536 : 32768,
		maxTokens: bigModel ? 16384 : 8192,
		compat: {
			supportsStore: false,
			supportsReasoningEffort: false,
			supportsDeveloperRole: false,
			requiresToolResultName: false,
			supportsStrictMode: false,
		},
	};
}

async function registerOllamaModels(): Promise<void> {
	// Only register ollama provider if ollama is actually reachable.
	// If offline, skip entirely — user can restart neuroloop when ollama comes online.
	const models: ReturnType<typeof ollamaModelEntry>[] = [];
	const seen = new Set<string>();
	let ollamaOnline = false;

	try {
		const res = await fetch("http://localhost:11434/api/tags", {
			signal: AbortSignal.timeout(3000),
		});
		if (res.ok) {
			ollamaOnline = true;
			// Add the default model first
			models.push(ollamaModelEntry(DEFAULT_OLLAMA_MODEL));
			seen.add(DEFAULT_OLLAMA_MODEL);

			type TagEntry = { name: string; details?: { parameter_size?: string } };
			const { models: tags = [] } = (await res.json()) as { models?: TagEntry[] };
			for (const tag of tags) {
				if (!seen.has(tag.name)) {
					models.push(ollamaModelEntry(tag.name, tag.details?.parameter_size ?? ""));
					seen.add(tag.name);
				}
			}
		}
	} catch {
		// Ollama not running — skip registration entirely.
	}

	if (!ollamaOnline) return;

	modelRuntime.registerProvider("ollama", {
		baseUrl: "http://localhost:11434/v1",
		// "OLLAMA_API_KEY" is treated as an env-var name by resolveConfigValue;
		// falls back to the literal string (truthy) so hasAuth("ollama") is always true.
		apiKey: "OLLAMA_API_KEY",
		api: "openai-completions",
		models,
	});
}

await registerOllamaModels();

// ---------------------------------------------------------------------------
// Resource loader
// ---------------------------------------------------------------------------

// Populated by skillsOverride; printed to the terminal after the TUI exits.
let loadedSkills: Skill[] = [];

// One per session: /resume can switch to a session from another directory.
async function createLoader(cwd: string): Promise<DefaultResourceLoader> {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: AGENT_DIR,
		settingsManager,

		// Load individual skills from ~/.neuroloop/skills first, then bundled ./skills.
		skillsOverride: (base) => {
			const extra: Skill[] = [];
			const seen = new Set(base.skills.map((s) => s.name));

			const addSkill = (skillFile: string): void => {
				if (!existsSync(skillFile)) return;
				const content = readFileSync(skillFile, "utf8");
				const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
				if (!fmMatch) return;

				const fm = fmMatch[1];
				const nameMatch = fm.match(/^name:\s*(.+)$/m);
				const descMatch = fm.match(/^description:\s*(.+)$/m);
				if (!nameMatch || !descMatch) return;

				const name = nameMatch[1].trim();
				if (seen.has(name)) return;
				seen.add(name);

				const baseDir = dirname(skillFile);
				extra.push({
					name,
					description: descMatch[1].trim(),
					filePath: skillFile,
					baseDir,
					sourceInfo: createSyntheticSourceInfo(skillFile, {
						source: "neuroloop/skills",
						scope: "project",
						origin: "top-level",
						baseDir,
					}),
					disableModelInvocation: false,
				});
			};

			for (const root of SKILLS_SCAN_DIRS) {
				if (!existsSync(root)) continue;
				addSkill(join(root, "SKILL.md"));

				for (const container of [root, join(root, "skills")]) {
					if (!existsSync(container)) continue;
					for (const entry of readdirSync(container, { withFileTypes: true })) {
						if (!entry.isDirectory()) continue;
						addSkill(join(container, entry.name, "SKILL.md"));
					}
				}
			}

			// METRICS.md as an additional reference skill.
			if (existsSync(METRICS_MD_PATH)) {
				extra.push({
					name: "neuroskill-metrics",
					description: "NeuroSkill EXG metrics reference — all indices, band powers, scores, and their scientific basis.",
					filePath: METRICS_MD_PATH,
					baseDir: NEUROLOOP_DIR,
					sourceInfo: createSyntheticSourceInfo(METRICS_MD_PATH, {
						source: "neuroloop",
						scope: "project",
						origin: "top-level",
						baseDir: NEUROLOOP_DIR,
					}),
					disableModelInvocation: false,
				});
			}

			loadedSkills = [...base.skills, ...extra];
			return { skills: loadedSkills, diagnostics: base.diagnostics };
		},

		// Brief context note (doesn't duplicate the skills above).
		agentsFilesOverride: (base) => {
			const note = [
				"# NeuroLoop Agent",
				"",
				"EXG-aware coding agent. A live neuroskill status snapshot is injected as an",
				"assistant message before every turn. Use the `neuroskill_run` tool to query",
				"any other neuroskill command.",
				"",
				`Skills cache dir: ${AGENT_SKILLS_DIR}`,
				`Bundled skills dir: ${SKILLS_DIR}`,
				`METRICS.md: ${METRICS_MD_PATH}`,
			].join("\n");

			return {
				agentsFiles: [
					...base.agentsFiles,
					{ path: `${basename(NEUROLOOP_DIR)}/NEUROLOOP.md`, content: note },
				],
			};
		},

		// Extension factory: neuroskill status hook + custom tools
		extensionFactories: [neuroloopExtension],
	});

	await loader.reload();
	return loader;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

// The runtime calls this for the first session and again on /new, /resume
// and /fork. Every session shares the one model runtime.
const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
	const resourceLoader = await createLoader(cwd);
	const result = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		resourceLoader,
		sessionManager,
		settingsManager,
		sessionStartEvent,
		// No explicit model — let findInitialModel choose:
		//   built-in providers win if they have API keys / OAuth tokens,
		//   otherwise the first Ollama model (gpt-oss:20b) is used.
	});
	return {
		...result,
		services: { cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] },
		diagnostics: [],
	};
};

const sessionRuntime = await createAgentSessionRuntime(createRuntime, {
	cwd: process.cwd(),
	agentDir: AGENT_DIR,
	sessionManager: SessionManager.create(process.cwd(), join(AGENT_DIR, "sessions")),
});

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const mode = new InteractiveMode(sessionRuntime, {
	modelFallbackMessage: sessionRuntime.modelFallbackMessage,
	initialMessage: process.argv[2],
});

// Patch skill display: compact comma-separated names for skills-cache items,
// normal per-line display for everything else.
const origFormatScopeGroups = (mode as any).formatScopeGroups.bind(mode);
const origFmtPath = (mode as any).formatDisplayPath.bind(mode);
(mode as any).formatScopeGroups = (groups: any[], options: any) => {
	const lines: string[] = [];
	for (const group of groups) {
		lines.push(`  \x1b[36m${group.scope}\x1b[0m`);
		const sorted = [...group.paths].sort((a: any, b: any) => a.path.localeCompare(b.path));
		const cacheItems: string[] = [];
		const otherItems: any[] = [];
		let cacheRoot = "";
		for (const item of sorted) {
			const p: string = item.path;
			const cacheMatch = p.match(/skills-cache\/(?:skills\/)?([^/]+)\/SKILL\.md$/);
			if (cacheMatch) {
				cacheItems.push(cacheMatch[1]);
				if (!cacheRoot) {
					cacheRoot = origFmtPath(p).replace(/(?:skills\/)?[^/]+\/SKILL\.md$/, "");
				}
			} else if (p.match(/skills-cache\/SKILL\.md$/)) {
				cacheRoot = origFmtPath(p).replace(/SKILL\.md$/, "");
			} else {
				otherItems.push(item);
			}
		}
		// Skills-cache: root line + comma-separated names
		if (cacheRoot || cacheItems.length > 0) {
			lines.push(`    root \x1b[2m${cacheRoot}\x1b[22m`);
			if (cacheItems.length > 0) {
				lines.push(`    \x1b[2m${cacheItems.join(", ")}\x1b[22m`);
			}
		}
		// Non-cache items: one per line, normal color, local paths as ./
		const cwd = process.cwd();
		for (const item of otherItems) {
			const p: string = item.path;
			const display = p.startsWith(cwd) ? "./" + relative(cwd, p) : options.formatPath(item);
			lines.push(`    ${display}`);
		}
		// Packages (unchanged)
		const sortedPkgs = Array.from((group.packages as Map<string, any[]>).entries()).sort(([a]: any, [b]: any) => a.localeCompare(b));
		for (const [source, items] of sortedPkgs) {
			lines.push(`    ${source}`);
			const sortedPkg = [...items].sort((a: any, b: any) => a.path.localeCompare(b.path));
			for (const item of sortedPkg) {
				lines.push(`\x1b[2m      ${options.formatPackagePath(item, source)}\x1b[22m`);
			}
		}
	}
	return lines.join("\n");
};

await mode.run();

// ---------------------------------------------------------------------------
// Post-exit: print loaded skills with package-relative paths.
// ---------------------------------------------------------------------------

console.log(`\nSkills loaded (${loadedSkills.length}):`);
for (const skill of loadedSkills) {
	console.log(`  ${skill.name}`);
}
