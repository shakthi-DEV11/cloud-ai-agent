import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { getDb, getDefaultDbPath, getUnifiedApiKey } from '../db/index.js';
import { restrictDirToOwner, restrictToOwner } from '../lib/file-permissions.js';
import { redactSecrets } from '../lib/log-redaction.js';

const execFileAsync = promisify(nodeExecFile);
const runtimeRequire = createRequire(import.meta.url);

export const AGENT_IDS = ['opencode', 'picoclaw', 'nanobot'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

const DEFAULT_AGENT_TIMEOUT_MS = 120_000;
const MIN_AGENT_TIMEOUT_MS = 5_000;
const MAX_AGENT_TIMEOUT_MS = 600_000;
const MAX_STDIO_BYTES = 512 * 1024;
const STOP_GRACE_MS = 3_000;
const MAX_SESSION_TITLE_LEN = 120;
const MAX_STORED_MESSAGES = 200;

export interface AgentToolEvent {
  tool: string;
  status: string;
  title?: string;
}

export interface AgentMessage {
  role: 'user' | 'assistant';
  content: string;
  isError?: boolean;
  reasoning?: string;
  toolEvents?: AgentToolEvent[];
  meta?: {
    agent: AgentId;
    model?: string;
    durationMs?: number;
  };
}

export interface AgentSessionSummary {
  id: number;
  agent: AgentId;
  sessionKey: string;
  title: string;
  model: string | null;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentSession extends Omit<AgentSessionSummary, 'messageCount'> {
  externalSessionId: string | null;
  messages: AgentMessage[];
  memorySummary: string | null;
}

export interface AgentBinaryStatus {
  id: AgentId;
  name: string;
  command: string;
  installed: boolean;
  version: string | null;
  memorySupported: boolean;
  active: boolean;
}

export interface ActiveAgentRun {
  runId: string;
  agent: AgentId;
  sessionKey: string;
  startedAt: number;
  pid: number | null;
}

export interface AgentRuntimeStatus {
  activeRun: ActiveAgentRun | null;
  agents: AgentBinaryStatus[];
  timeoutMs: number;
}

export interface AgentRunRequest {
  agent: AgentId;
  prompt: string;
  sessionKey?: string;
  model?: string;
}

export interface AgentRunResult {
  session: AgentSession;
  reply: string;
  reasoning?: string;
  toolEvents?: AgentToolEvent[];
  durationMs: number;
  memoryPersisted: boolean;
}

export class AgentRuntimeError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = 'AgentRuntimeError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface SpawnedProcess {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdio: ['ignore', 'pipe', 'pipe'];
    detached: boolean;
  },
) => SpawnedProcess;

export type ProbeFn = (command: string, args: string[]) => Promise<{ ok: boolean; version: string | null }>;

export interface AgentRuntimeDeps {
  spawn?: SpawnFn;
  probe?: ProbeFn;
  rootDir?: string;
  gatewayPort?: number;
  getApiKey?: () => string;
  timeoutMs?: number;
}

interface InternalActiveRun extends ActiveAgentRun {
  child: SpawnedProcess;
  aborted: boolean;
  timedOut: boolean;
}

const AGENT_META: Record<AgentId, { name: string; command: string; versionArgs: string[] }> = {
  opencode: { name: 'OpenCode', command: 'opencode', versionArgs: ['--version'] },
  picoclaw: { name: 'PicoClaw', command: 'picoclaw', versionArgs: ['version'] },
  nanobot: { name: 'Nanobot', command: 'nanobot', versionArgs: ['--version'] },
};

const SAFE_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'TIKTOKEN_CACHE_DIR',
] as const;

let activeRun: InternalActiveRun | null = null;
let cachedProbeStatuses: { expiresAt: number; agents: Omit<AgentBinaryStatus, 'active'>[] } | null = null;
const PROBE_CACHE_MS = 60_000;

export function isAgentId(value: string): value is AgentId {
  return (AGENT_IDS as readonly string[]).includes(value);
}

export function parseAgentTimeoutMs(raw = process.env.AGENT_EXEC_TIMEOUT_MS): number {
  if (!raw || !raw.trim()) return DEFAULT_AGENT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_AGENT_TIMEOUT_MS;
  return Math.min(MAX_AGENT_TIMEOUT_MS, Math.max(MIN_AGENT_TIMEOUT_MS, Math.floor(n)));
}

export function resolveAgentRootDir(override?: string): string {
  const explicit = override?.trim() || process.env.AGENT_WORKSPACE_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(path.dirname(getDefaultDbPath()), 'agents');
}

function resolveGatewayPort(override?: number): number {
  if (override && Number.isInteger(override) && override > 0 && override <= 65535) return override;
  const parsed = Number(process.env.PORT ?? 3001);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  return 3001;
}

function ensurePrivateDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  restrictDirToOwner(dirPath);
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  restrictToOwner(tmp);
  fs.renameSync(tmp, filePath);
  restrictToOwner(filePath);
}

export function redactAgentText(text: string, apiKey?: string): string {
  let out = redactSecrets(text);
  const candidates = [
    apiKey,
    process.env.ENCRYPTION_KEY,
    process.env.FREELLMAPI_SETUP_CODE,
    process.env.FREELLMAPI_SELF_UPDATE_TOKEN,
    process.env.FREEAPI_DB_BACKUP_TOKEN,
    process.env.OIDC_CLIENT_SECRET,
  ];
  for (const secret of candidates) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[redacted-secret]');
    }
  }
  return out;
}

export interface AgentPaths {
  baseDir: string;
  homeDir: string;
  workspaceDir: string;
  tmpDir: string;
  xdgConfigDir: string;
  xdgDataDir: string;
  xdgStateDir: string;
  xdgCacheDir: string;
  configPath: string;
}

export function getAgentPaths(agent: AgentId, rootDir?: string): AgentPaths {
  const root = resolveAgentRootDir(rootDir);
  const baseDir = path.join(root, agent);
  const homeDir = path.join(baseDir, 'home');
  const workspaceDir = path.join(baseDir, 'workspace');
  const tmpDir = path.join(baseDir, 'tmp');
  const xdgConfigDir = path.join(baseDir, 'xdg-config');
  const xdgDataDir = path.join(baseDir, 'xdg-data');
  const xdgStateDir = path.join(baseDir, 'xdg-state');
  const xdgCacheDir = path.join(baseDir, 'xdg-cache');

  const configPath =
    agent === 'opencode'
      ? path.join(xdgConfigDir, 'opencode', 'opencode.json')
      : path.join(homeDir, 'config.json');

  return {
    baseDir,
    homeDir,
    workspaceDir,
    tmpDir,
    xdgConfigDir,
    xdgDataDir,
    xdgStateDir,
    xdgCacheDir,
    configPath,
  };
}

export function ensureAgentDirectories(paths: AgentPaths): void {
  ensurePrivateDir(path.dirname(paths.baseDir));
  ensurePrivateDir(paths.baseDir);
  ensurePrivateDir(paths.homeDir);
  ensurePrivateDir(paths.workspaceDir);
  ensurePrivateDir(paths.tmpDir);
  ensurePrivateDir(paths.xdgConfigDir);
  ensurePrivateDir(paths.xdgDataDir);
  ensurePrivateDir(paths.xdgStateDir);
  ensurePrivateDir(paths.xdgCacheDir);
}

/**
 * Build a minimal, secret-stripped environment for child agent processes.
 * Gateway credentials (ENCRYPTION_KEY, OIDC_*, provider keys, DB paths, etc.)
 * are NEVER forwarded to child processes.
 */
export function buildSanitizedAgentEnv(agent: AgentId, paths: AgentPaths): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  if (!env.PATH) {
    env.PATH = '/opt/nanobot/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  }
  if (!env.TERM) env.TERM = 'dumb';
  if (!env.LANG) env.LANG = 'C.UTF-8';

  env.HOME = paths.homeDir;
  env.TMPDIR = paths.tmpDir;
  env.TEMP = paths.tmpDir;
  env.TMP = paths.tmpDir;
  env.NO_COLOR = '1';
  env.CI = '1';

  if (agent === 'opencode') {
    env.XDG_CONFIG_HOME = paths.xdgConfigDir;
    env.XDG_DATA_HOME = paths.xdgDataDir;
    env.XDG_STATE_HOME = paths.xdgStateDir;
    env.XDG_CACHE_HOME = paths.xdgCacheDir;
    env.OPENCODE_CONFIG = paths.configPath;
    env.OPENCODE_DISABLE_AUTOUPDATE = '1';
    env.NODE_OPTIONS = '--max-old-space-size=256';
  }
  if (agent === 'picoclaw') {
    // PicoClaw prints TZ/ZONEINFO debug lines on stdout when TZ is set.
    delete env.TZ;
    env.PICOCLAW_HOME = paths.homeDir;
    env.PICOCLAW_CONFIG = paths.configPath;
    // Constrain Go heap to stay comfortably inside Render Free 512 MiB RAM.
    env.GOMEMLIMIT = '192MiB';
    env.GOGC = '50';
  } else if (agent === 'nanobot') {
    env.NANOBOT_HOME = paths.homeDir;
    env.PYTHONUNBUFFERED = '1';
    env.PYTHONDONTWRITEBYTECODE = '1';
  }

  return env;
}

function syncOpencodeStoredCredential(xdgDataDir: string, apiKey: string): void {
  const dbPath = path.join(xdgDataDir, 'opencode', 'opencode.db');
  if (!fs.existsSync(dbPath)) return;

  let db: {
    exec: (sql: string) => unknown;
    prepare: (sql: string) => { all: (...p: unknown[]) => unknown[]; run: (...p: unknown[]) => unknown };
    close: () => unknown;
  } | null = null;

  try {
    const BetterSqlite = runtimeRequire('better-sqlite3') as new (file: string) => typeof db;
    db = new BetterSqlite(dbPath);
    if (!db) return;
    db.exec('PRAGMA busy_timeout = 3000');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'").all();
    if (tables.length === 0) return;
    const rows = db.prepare('SELECT id, value FROM credential WHERE integration_id = ?').all('freellmapi') as Array<{
      id: string;
      value: string;
    }>;
    if (rows.length === 0) return;
    const update = db.prepare('UPDATE credential SET value = ?, time_updated = ? WHERE id = ?');
    for (const row of rows) {
      let parsed: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(row.value);
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
      if (parsed.key === apiKey) continue;
      update.run(JSON.stringify({ type: 'key', ...parsed, key: apiKey }), Date.now(), row.id);
    }
  } catch {
    // Best-effort sync only; opencode.json and auth.json carry the active key.
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export function writeAgentConfiguration(
  agent: AgentId,
  paths: AgentPaths,
  opts: { baseUrl: string; apiKey: string; model: string },
): void {
  ensureAgentDirectories(paths);
  const effectiveModel = opts.model.trim() || 'auto';

  if (agent === 'opencode') {
    const opencodeConfig = {
      $schema: 'https://opencode.ai/config.json',
      update: 'disable',
      share: 'disabled',
      snapshots: false,
      automations: false,
      lsp: false,
      permissions: [
        { action: 'bash', resource: '*', effect: 'deny' },
        { action: 'external_directory', resource: '*', effect: 'deny' },
      ],
      model: `freellmapi/${effectiveModel}`,
      provider: {
        freellmapi: {
          npm: '@ai-sdk/openai-compatible',
          name: 'FreeLLMAPI',
          options: {
            baseURL: opts.baseUrl,
            apiKey: opts.apiKey,
          },
          models: {
            [effectiveModel]: {
              name: effectiveModel === 'auto' ? 'FreeLLMAPI Auto Router' : effectiveModel,
              limit: { context: 131072, output: 16384 },
            },
          },
        },
      },
    };
    writePrivateFileAtomic(paths.configPath, JSON.stringify(opencodeConfig, null, 2));

    const authPath = path.join(paths.xdgDataDir, 'opencode', 'auth.json');
    writePrivateFileAtomic(authPath, JSON.stringify({ freellmapi: { type: 'api', key: opts.apiKey } }, null, 2));
    syncOpencodeStoredCredential(paths.xdgDataDir, opts.apiKey);
    return;
  }

  if (agent === 'picoclaw') {
    const picoclawConfig = {
      version: 3,
      agents: {
        defaults: {
          workspace: paths.workspaceDir,
          restrict_to_workspace: true,
          model_name: 'freellmapi',
          max_tokens: 4096,
          context_window: 131072,
          temperature: 0.7,
          max_tool_iterations: 15,
          summarize_message_threshold: 20,
          summarize_token_percent: 75,
          max_llm_retries: 2,
          llm_retry_backoff_secs: 2,
          tool_feedback: { enabled: false, max_args_length: 300, separate_messages: false },
        },
      },
      evolution: { enabled: false },
      model_list: [
        {
          model_name: 'freellmapi',
          provider: 'openai',
          model: effectiveModel,
          api_base: opts.baseUrl,
          api_keys: [opts.apiKey],
        },
      ],
      tools: {
        filter_sensitive_data: true,
        exec: { enabled: false, allow_remote: false },
        cron: { enabled: false, allow_command: false },
      },
    };
    writePrivateFileAtomic(paths.configPath, JSON.stringify(picoclawConfig, null, 2));
    return;
  }

  const nanobotConfig = {
    agents: {
      defaults: {
        workspace: paths.workspaceDir,
        model: effectiveModel,
        provider: 'custom',
        maxTokens: 4096,
        contextWindowTokens: 131072,
        maxToolIterations: 25,
      },
    },
    providers: {
      custom: {
        apiKey: opts.apiKey,
        apiBase: opts.baseUrl,
      },
    },
    tools: {
      restrictToWorkspace: true,
      webuiAllowLocalServiceAccess: false,
      webuiAllowRemotePackageInstall: false,
      exec: { enable: false },
    },
  };
  writePrivateFileAtomic(paths.configPath, JSON.stringify(nanobotConfig, null, 2));
}

export function buildAgentInvocation(
  agent: AgentId,
  paths: AgentPaths,
  opts: {
    prompt: string;
    sessionKey: string;
    externalSessionId: string | null;
    model: string;
  },
): { command: string; args: string[] } {
  const effectiveModel = opts.model.trim() || 'auto';

  if (agent === 'opencode') {
    const args = ['run', '--standalone', '--format', 'json', '-m', `freellmapi/${effectiveModel}`];
    if (opts.externalSessionId) {
      args.push('--session', opts.externalSessionId);
    }
    args.push(opts.prompt);
    return { command: 'opencode', args };
  }

  if (agent === 'picoclaw') {
    return {
      command: 'picoclaw',
      args: ['--no-color', 'agent', '-m', opts.prompt, '-s', opts.sessionKey],
    };
  }

  return {
    command: 'nanobot',
    args: [
      'agent',
      '--classic',
      '--no-markdown',
      '--no-logs',
      '-c',
      paths.configPath,
      '-w',
      paths.workspaceDir,
      '-s',
      opts.sessionKey,
      '-m',
      opts.prompt,
    ],
  };
}

export function parseOpencodeJsonOutput(rawStdout: string): {
  reply: string;
  reasoning?: string;
  toolEvents: AgentToolEvent[];
  externalSessionId: string | null;
  errorMessage: string | null;
} {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolEvents: AgentToolEvent[] = [];
  let externalSessionId: string | null = null;
  let errorMessage: string | null = null;
  let parsedAnyJson = false;

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
      parsedAnyJson = true;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (typeof obj.sessionID === 'string' && !externalSessionId) {
      externalSessionId = obj.sessionID;
    }
    if (typeof obj.part?.sessionID === 'string' && !externalSessionId) {
      externalSessionId = obj.part.sessionID;
    }

    if (obj.type === 'text' && typeof obj.part?.text === 'string') {
      textParts.push(obj.part.text);
    } else if (obj.type === 'reasoning' && typeof obj.part?.text === 'string') {
      reasoningParts.push(obj.part.text);
    } else if (obj.type === 'tool_use' && obj.part) {
      toolEvents.push({
        tool: String(obj.part.tool ?? 'tool'),
        status: String(obj.part.state?.status ?? 'completed'),
        ...(obj.part.state?.title ? { title: String(obj.part.state.title) } : {}),
      });
    } else if (obj.type === 'error' && obj.error?.message) {
      errorMessage = String(obj.error.message);
    }
  }

  const reply = parsedAnyJson ? textParts.join('\n\n').trim() : rawStdout.trim();
  const reasoning = reasoningParts.join('\n\n').trim() || undefined;
  return { reply, reasoning, toolEvents, externalSessionId, errorMessage };
}

export function cleanPlainAgentOutput(agent: AgentId, rawStdout: string): string {
  // Strip ANSI escape codes if any slipped through.
  // eslint-disable-next-line no-control-regex
  let text = rawStdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();
  if (agent === 'picoclaw') {
    // Strip PicoClaw's startup ASCII banner and optional TZ debug header lines.
    const filtered = text
      .split(/\r?\n/)
      .filter(line => !/[█╗╔═╚╝║]/.test(line) && !/^(?:TZ|ZONEINFO) environment:|^Time zone loaded successfully:/i.test(line.trim()))
      .join('\n')
      .trim();
    text = filtered.replace(/^(?:🦞|🤖|picoclaw:?)\s*/i, '').trim();
  }
  return text;
}

async function defaultProbe(command: string, args: string[]): Promise<{ ok: boolean; version: string | null }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      env: {
        PATH: process.env.PATH || '/opt/nanobot/bin:/usr/local/bin:/usr/bin:/bin',
        HOME: '/tmp',
      },
    });
    const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
    const firstLine = combined.split(/\r?\n/).find(l => l.trim().length > 0)?.trim() ?? null;
    return { ok: true, version: firstLine ? firstLine.slice(0, 80) : null };
  } catch {
    return { ok: false, version: null };
  }
}

export async function getAgentRuntimeStatus(deps?: AgentRuntimeDeps): Promise<AgentRuntimeStatus> {
  const probe = deps?.probe ?? defaultProbe;
  const now = Date.now();

  if (!deps?.probe && cachedProbeStatuses && cachedProbeStatuses.expiresAt > now) {
    return {
      activeRun: activeRun ? toPublicActiveRun(activeRun) : null,
      agents: cachedProbeStatuses.agents.map(a => ({ ...a, active: activeRun?.agent === a.id })),
      timeoutMs: parseAgentTimeoutMs(),
    };
  }

  const results = await Promise.all(
    AGENT_IDS.map(async (id) => {
      const meta = AGENT_META[id];
      const probed = await probe(meta.command, meta.versionArgs);
      return {
        id,
        name: meta.name,
        command: meta.command,
        installed: probed.ok,
        version: probed.version,
        memorySupported: true,
      };
    }),
  );

  if (!deps?.probe) {
    cachedProbeStatuses = { expiresAt: now + PROBE_CACHE_MS, agents: results };
  }

  return {
    activeRun: activeRun ? toPublicActiveRun(activeRun) : null,
    agents: results.map(a => ({ ...a, active: activeRun?.agent === a.id })),
    timeoutMs: parseAgentTimeoutMs(),
  };
}

function toPublicActiveRun(run: InternalActiveRun): ActiveAgentRun {
  return {
    runId: run.runId,
    agent: run.agent,
    sessionKey: run.sessionKey,
    startedAt: run.startedAt,
    pid: run.pid,
  };
}

function terminateProcessTree(child: SpawnedProcess): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch { /* ignore */ }
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch { /* ignore */ }
      }
    }, STOP_GRACE_MS);
    timer.unref?.();
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch { /* ignore */ }
}

export function stopActiveAgentRun(): { stopped: boolean; run: ActiveAgentRun | null } {
  if (!activeRun) return { stopped: false, run: null };
  const snapshot = toPublicActiveRun(activeRun);
  activeRun.aborted = true;
  terminateProcessTree(activeRun.child);
  return { stopped: true, run: snapshot };
}

export function getActiveAgentRun(): ActiveAgentRun | null {
  return activeRun ? toPublicActiveRun(activeRun) : null;
}

// ── SQLite Session Persistence ─────────────────────────────────────────────

interface AgentSessionRow {
  id: number;
  agent: string;
  session_key: string;
  external_session_id: string | null;
  title: string;
  model: string | null;
  messages_json: string;
  memory_summary: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface AgentSessionSummaryRow {
  id: number;
  agent: string;
  session_key: string;
  title: string;
  model: string | null;
  message_count: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

function parseSessionMessages(json: string): AgentMessage[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as AgentMessage[]) : [];
  } catch {
    return [];
  }
}

function toSession(row: AgentSessionRow): AgentSession {
  return {
    id: row.id,
    agent: (isAgentId(row.agent) ? row.agent : 'opencode'),
    sessionKey: row.session_key,
    externalSessionId: row.external_session_id,
    title: row.title,
    model: row.model,
    messages: parseSessionMessages(row.messages_json),
    memorySummary: row.memory_summary,
    createdAt: row.created_at_ms,
    updatedAt: row.updated_at_ms,
  };
}

function autoSessionTitle(prompt: string): string {
  const firstLine = prompt.split('\n').map(l => l.trim()).find(Boolean) ?? 'Agent session';
  const compact = firstLine.replace(/\s+/g, ' ').trim();
  if (compact.length <= MAX_SESSION_TITLE_LEN) return compact;
  return `${compact.slice(0, MAX_SESSION_TITLE_LEN - 1).trimEnd()}…`;
}

export function listAgentSessions(agent?: AgentId): AgentSessionSummary[] {
  const db = getDb();
  const rows = (
    agent
      ? db.prepare(`
          SELECT id, agent, session_key, title, model,
                 json_array_length(messages_json) AS message_count,
                 created_at_ms, updated_at_ms
            FROM agent_sessions
           WHERE agent = ?
           ORDER BY updated_at_ms DESC
        `).all(agent)
      : db.prepare(`
          SELECT id, agent, session_key, title, model,
                 json_array_length(messages_json) AS message_count,
                 created_at_ms, updated_at_ms
            FROM agent_sessions
           ORDER BY updated_at_ms DESC
        `).all()
  ) as AgentSessionSummaryRow[];

  return rows.map(r => ({
    id: r.id,
    agent: isAgentId(r.agent) ? r.agent : 'opencode',
    sessionKey: r.session_key,
    title: r.title,
    model: r.model,
    messageCount: r.message_count ?? 0,
    createdAt: r.created_at_ms,
    updatedAt: r.updated_at_ms,
  }));
}

export function getAgentSessionById(id: number): AgentSession | null {
  const row = getDb()
    .prepare('SELECT * FROM agent_sessions WHERE id = ?')
    .get(id) as AgentSessionRow | undefined;
  return row ? toSession(row) : null;
}

export function getAgentSessionByKey(sessionKey: string): AgentSession | null {
  const row = getDb()
    .prepare('SELECT * FROM agent_sessions WHERE session_key = ?')
    .get(sessionKey) as AgentSessionRow | undefined;
  return row ? toSession(row) : null;
}

function ensureAgentSession(agent: AgentId, requestedKey: string | undefined, model: string, prompt: string): AgentSession {
  const cleanKey = requestedKey?.trim();
  if (cleanKey) {
    const existing = getAgentSessionByKey(cleanKey);
    if (existing) {
      if (existing.agent !== agent) {
        throw new AgentRuntimeError(
          `Session "${cleanKey}" belongs to ${existing.agent}, not ${agent}`,
          400,
          'session_agent_mismatch',
        );
      }
      return existing;
    }
  }

  const sessionKey = cleanKey || `web:${agent}:${crypto.randomUUID().slice(0, 12)}`;
  const now = Date.now();
  const title = autoSessionTitle(prompt);
  const info = getDb()
    .prepare(`
      INSERT INTO agent_sessions (
        agent, session_key, external_session_id, title, model, messages_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, NULL, ?, ?, '[]', ?, ?)
    `)
    .run(agent, sessionKey, title, model, now, now);

  const created = getAgentSessionById(Number(info.lastInsertRowid));
  if (!created) throw new Error('Failed to create agent session');
  return created;
}

function saveAgentSessionMessages(
  sessionId: number,
  messages: AgentMessage[],
  opts: { model?: string; externalSessionId?: string | null },
): AgentSession {
  const bounded = messages.slice(-MAX_STORED_MESSAGES);
  const now = Date.now();
  getDb()
    .prepare(`
      UPDATE agent_sessions
         SET messages_json = ?,
             model = COALESCE(?, model),
             external_session_id = COALESCE(?, external_session_id),
             updated_at_ms = ?
       WHERE id = ?
    `)
    .run(JSON.stringify(bounded), opts.model ?? null, opts.externalSessionId ?? null, now, sessionId);

  const updated = getAgentSessionById(sessionId);
  if (!updated) throw new Error('Failed to reload agent session');
  return updated;
}

export function deleteAgentSession(id: number): boolean {
  const session = getAgentSessionById(id);
  if (!session) return false;
  if (activeRun && activeRun.sessionKey === session.sessionKey) {
    throw new AgentRuntimeError('Cannot delete an active agent session while it is running', 409, 'agent_busy');
  }
  const result = getDb().prepare('DELETE FROM agent_sessions WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}

export function resetAgentMemory(agent: AgentId, rootDir?: string): { clearedSessions: number } {
  if (activeRun && activeRun.agent === agent) {
    throw new AgentRuntimeError(
      `Cannot reset ${AGENT_META[agent].name} memory while a run is active`,
      409,
      'agent_busy',
    );
  }

  const result = getDb().prepare('DELETE FROM agent_sessions WHERE agent = ?').run(agent);
  const paths = getAgentPaths(agent, rootDir);

  if (agent === 'opencode') {
    const dbDir = path.join(paths.xdgDataDir, 'opencode');
    if (fs.existsSync(dbDir)) {
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  }

  for (const target of [paths.workspaceDir, paths.tmpDir]) {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  }
  ensureAgentDirectories(paths);

  return { clearedSessions: Number(result.changes) };
}

function defaultSpawn(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdio: ['ignore', 'pipe', 'pipe'];
    detached: boolean;
  },
): SpawnedProcess {
  return nodeSpawn(command, args, options) as unknown as ChildProcess;
}

export async function runAgentTurn(
  request: AgentRunRequest,
  deps?: AgentRuntimeDeps,
): Promise<AgentRunResult> {
  const { agent } = request;
  const prompt = request.prompt.trim();
  if (!prompt) {
    throw new AgentRuntimeError('Prompt must not be empty', 400, 'invalid_request_error');
  }

  if (activeRun) {
    throw new AgentRuntimeError(
      `Another agent (${AGENT_META[activeRun.agent].name}) is currently running. Stop it or wait for completion.`,
      409,
      'agent_busy',
    );
  }

  const model = request.model?.trim() || 'auto';
  const apiKey = (deps?.getApiKey ?? getUnifiedApiKey)();
  if (!apiKey) {
    throw new AgentRuntimeError('Unified API key is not configured', 500, 'configuration_error');
  }

  const port = resolveGatewayPort(deps?.gatewayPort);
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const paths = getAgentPaths(agent, deps?.rootDir);

  writeAgentConfiguration(agent, paths, { baseUrl, apiKey, model });

  const session = ensureAgentSession(agent, request.sessionKey, model, prompt);
  const invocation = buildAgentInvocation(agent, paths, {
    prompt,
    sessionKey: session.sessionKey,
    externalSessionId: session.externalSessionId,
    model,
  });
  const env = buildSanitizedAgentEnv(agent, paths);
  const spawn = deps?.spawn ?? defaultSpawn;
  const timeoutMs = deps?.timeoutMs ?? parseAgentTimeoutMs();
  const startedAt = Date.now();
  const runId = crypto.randomUUID();

  let child: SpawnedProcess;
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd: paths.workspaceDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (err: any) {
    throw new AgentRuntimeError(
      redactAgentText(err?.message || `Failed to start ${AGENT_META[agent].name}`, apiKey),
      503,
      'agent_unavailable',
    );
  }

  const runState: InternalActiveRun = {
    runId,
    agent,
    sessionKey: session.sessionKey,
    startedAt,
    pid: child.pid ?? null,
    child,
    aborted: false,
    timedOut: false,
  };
  activeRun = runState;

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stdoutBytes < MAX_STDIO_BYTES) {
      const slice = buf.subarray(0, MAX_STDIO_BYTES - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    }
  });

  child.stderr?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes < MAX_STDIO_BYTES) {
      const slice = buf.subarray(0, MAX_STDIO_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    }
  });

  const timeoutHandle = setTimeout(() => {
    runState.timedOut = true;
    terminateProcessTree(child);
  }, timeoutMs);
  timeoutHandle.unref?.();

  const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: Error }>((resolve) => {
    let settled = false;
    const finish = (res: { code: number | null; signal: NodeJS.Signals | null; spawnErr?: Error }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    child.on('error', (err) => finish({ code: null, signal: null, spawnErr: err }));
    child.on('close', (code, signal) => finish({ code, signal }));
  }).finally(() => {
    clearTimeout(timeoutHandle);
    if (activeRun?.runId === runId) {
      activeRun = null;
    }
  });

  const durationMs = Date.now() - startedAt;
  const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
  const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
  const userMessage: AgentMessage = { role: 'user', content: prompt };

  if (exitResult.spawnErr) {
    const errCode = (exitResult.spawnErr as NodeJS.ErrnoException).code === 'ENOENT' ? 503 : 500;
    throw new AgentRuntimeError(
      errCode === 503
        ? `${AGENT_META[agent].name} CLI (${invocation.command}) is not installed in this runtime environment.`
        : redactAgentText(exitResult.spawnErr.message, apiKey),
      errCode,
      errCode === 503 ? 'agent_unavailable' : 'agent_exec_error',
    );
  }

  if (runState.aborted) {
    const abortedMsg: AgentMessage = {
      role: 'assistant',
      content: `${AGENT_META[agent].name} run stopped by user.`,
      isError: true,
      meta: { agent, model, durationMs },
    };
    saveAgentSessionMessages(session.id, [...session.messages, userMessage, abortedMsg], { model });
    throw new AgentRuntimeError(`${AGENT_META[agent].name} run was stopped.`, 499, 'agent_aborted');
  }

  if (runState.timedOut) {
    const timeoutErrMsg = `${AGENT_META[agent].name} timed out after ${Math.round(timeoutMs / 1000)}s.`;
    const failedMsg: AgentMessage = {
      role: 'assistant',
      content: timeoutErrMsg,
      isError: true,
      meta: { agent, model, durationMs },
    };
    saveAgentSessionMessages(session.id, [...session.messages, userMessage, failedMsg], { model });
    throw new AgentRuntimeError(timeoutErrMsg, 504, 'agent_timeout');
  }

  let reply = '';
  let reasoning: string | undefined;
  let toolEvents: AgentToolEvent[] | undefined;
  let externalSessionId: string | null = null;
  let structuredError: string | null = null;

  if (agent === 'opencode') {
    const parsed = parseOpencodeJsonOutput(rawStdout);
    reply = parsed.reply;
    reasoning = parsed.reasoning;
    toolEvents = parsed.toolEvents.length > 0 ? parsed.toolEvents : undefined;
    externalSessionId = parsed.externalSessionId;
    structuredError = parsed.errorMessage;
  } else {
    reply = cleanPlainAgentOutput(agent, rawStdout);
  }

  const safeReply = redactAgentText(reply, apiKey);
  const safeReasoning = reasoning ? redactAgentText(reasoning, apiKey) : undefined;
  const safeStderr = redactAgentText(rawStderr.trim(), apiKey);

  if (exitResult.code !== 0 || structuredError) {
    const errDetail = redactAgentText(
      structuredError || safeStderr || safeReply || `${AGENT_META[agent].name} exited with status ${exitResult.code ?? exitResult.signal}`,
      apiKey,
    );
    const failedMsg: AgentMessage = {
      role: 'assistant',
      content: errDetail,
      isError: true,
      meta: { agent, model, durationMs },
    };
    saveAgentSessionMessages(session.id, [...session.messages, userMessage, failedMsg], {
      model,
      externalSessionId,
    });
    throw new AgentRuntimeError(errDetail, 502, 'agent_exec_failed');
  }

  const finalReply = safeReply || '(Agent completed with no text output)';
  const assistantMessage: AgentMessage = {
    role: 'assistant',
    content: finalReply,
    ...(safeReasoning ? { reasoning: safeReasoning } : {}),
    ...(toolEvents ? { toolEvents } : {}),
    meta: { agent, model, durationMs },
  };

  const updatedSession = saveAgentSessionMessages(
    session.id,
    [...session.messages, userMessage, assistantMessage],
    { model, externalSessionId },
  );

  return {
    session: updatedSession,
    reply: finalReply,
    ...(safeReasoning ? { reasoning: safeReasoning } : {}),
    ...(toolEvents ? { toolEvents } : {}),
    durationMs,
    memoryPersisted: true,
  };
}
