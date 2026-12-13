import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getUnifiedApiKey, initDb } from '../../db/index.js';
import {
  buildAgentInvocation,
  buildSanitizedAgentEnv,
  cleanPlainAgentOutput,
  getAgentPaths,
  parseOpencodeJsonOutput,
  redactAgentText,
  resetAgentMemory,
  runAgentTurn,
  stopActiveAgentRun,
  writeAgentConfiguration,
  type SpawnedProcess,
} from '../../services/agent-runtime.js';

class FakeProcess extends EventEmitter implements SpawnedProcess {
  pid = 424242;
  stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

async function call(app: Express, method: string, urlPath: string, body?: unknown, token?: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

describe('Cloud Agent Runtime & Routes', () => {
  let app: Express;
  let token = '';
  let tmpRoot = '';

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.FREELLMAPI_SETUP_CODE = 'setup-secret-123';
    process.env.OIDC_CLIENT_SECRET = 'oidc-secret-xyz';
    initDb(':memory:');
    app = createApp();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-agent-test-'));

    const setup = await call(app, 'POST', '/api/auth/setup', {
      email: 'ops@example.com',
      password: 'strongpassword123',
    });
    expect(setup.status).toBe(201);
    token = setup.body.token;
  });

  afterAll(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    stopActiveAgentRun();
  });

  it('requires authenticated dashboard session and rejects unified /v1 key on /api/agents/*', async () => {
    const unifiedKey = getUnifiedApiKey();
    expect((await call(app, 'GET', '/api/agents/status')).status).toBe(401);
    expect((await call(app, 'GET', '/api/agents/status', undefined, unifiedKey)).status).toBe(401);
    expect((await call(app, 'POST', '/api/agents/run', { agent: 'opencode', prompt: 'hi' })).status).toBe(401);
    expect((await call(app, 'POST', '/api/agents/stop', undefined, unifiedKey)).status).toBe(401);

    const authed = await call(app, 'GET', '/api/agents/status', undefined, token);
    expect(authed.status).toBe(200);
    expect(authed.body.agents.map((a: { id: string }) => a.id)).toEqual(['opencode', 'picoclaw', 'nanobot']);
  });

  it('strips gateway secrets from sanitized child environment', () => {
    const paths = getAgentPaths('picoclaw', tmpRoot);
    const env = buildSanitizedAgentEnv('picoclaw', paths);
    expect(env.ENCRYPTION_KEY).toBeUndefined();
    expect(env.FREELLMAPI_SETUP_CODE).toBeUndefined();
    expect(env.OIDC_CLIENT_SECRET).toBeUndefined();
    expect(env.HOME).toBe(paths.homeDir);
    expect(env.PICOCLAW_HOME).toBe(paths.homeDir);
    expect(env.GOMEMLIMIT).toBe('192MiB');
    expect(env.TZ).toBeUndefined();
  });

  it('writes restricted 0600 configs pointing to local FreeLLMAPI with shell exec disabled', () => {
    const apiKey = 'freellmapi-test-unified-key-123456';
    const baseUrl = 'http://127.0.0.1:3001/v1';

    const ocPaths = getAgentPaths('opencode', tmpRoot);
    writeAgentConfiguration('opencode', ocPaths, { baseUrl, apiKey, model: 'auto' });
    const ocConfig = JSON.parse(fs.readFileSync(ocPaths.configPath, 'utf8'));
    expect(ocConfig.model).toBe('freellmapi/auto');
    expect(ocConfig.provider.freellmapi.options.baseURL).toBe(baseUrl);
    expect(ocConfig.provider.freellmapi.options.apiKey).toBe(apiKey);
    expect(ocConfig.permissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'bash', effect: 'deny' }),
        expect.objectContaining({ action: 'external_directory', effect: 'deny' }),
      ]),
    );
    expect(fs.statSync(ocPaths.configPath).mode & 0o777).toBe(0o600);

    const pcPaths = getAgentPaths('picoclaw', tmpRoot);
    writeAgentConfiguration('picoclaw', pcPaths, { baseUrl, apiKey, model: 'auto' });
    const pcConfig = JSON.parse(fs.readFileSync(pcPaths.configPath, 'utf8'));
    expect(pcConfig.agents.defaults.restrict_to_workspace).toBe(true);
    expect(pcConfig.tools.exec.enabled).toBe(false);
    expect(pcConfig.model_list[0].api_base).toBe(baseUrl);
    expect(pcConfig.model_list[0].api_keys).toEqual([apiKey]);

    const nbPaths = getAgentPaths('nanobot', tmpRoot);
    writeAgentConfiguration('nanobot', nbPaths, { baseUrl, apiKey, model: 'auto' });
    const nbConfig = JSON.parse(fs.readFileSync(nbPaths.configPath, 'utf8'));
    expect(nbConfig.providers.custom.apiBase).toBe(baseUrl);
    expect(nbConfig.providers.custom.apiKey).toBe(apiKey);
    expect(nbConfig.tools.restrictToWorkspace).toBe(true);
    expect(nbConfig.tools.exec.enable).toBe(false);
  });

  it('parses OpenCode JSON events and cleans PicoClaw banner output', () => {
    const parsed = parseOpencodeJsonOutput([
      JSON.stringify({ type: 'step_start', sessionID: 'ses_123', part: { id: 'p1', sessionID: 'ses_123' } }),
      JSON.stringify({ type: 'reasoning', part: { text: 'Thinking step' } }),
      JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { status: 'completed', title: 'Read file' } } }),
      JSON.stringify({ type: 'text', part: { text: 'Final answer' } }),
    ].join('\n'));

    expect(parsed.externalSessionId).toBe('ses_123');
    expect(parsed.reasoning).toBe('Thinking step');
    expect(parsed.toolEvents).toEqual([{ tool: 'read', status: 'completed', title: 'Read file' }]);
    expect(parsed.reply).toBe('Final answer');

    const cleaned = cleanPlainAgentOutput('picoclaw', '█████╗\n╚════╝\nTZ environment: UTC\n🦞 Hello world\n');
    expect(cleaned).toBe('Hello world');
  });

  it('enforces single active agent execution and persists session memory across turns', async () => {
    const invocations: Array<{ command: string; args: string[] }> = [];
    let holdChild: FakeProcess | null = null;

    const firstPromise = runAgentTurn(
      { agent: 'opencode', prompt: 'Remember alpha=42' },
      {
        rootDir: tmpRoot,
        gatewayPort: 3001,
        getApiKey: () => 'freellmapi-secret-key-999',
        spawn: (command, args) => {
          invocations.push({ command, args });
          const proc = new FakeProcess();
          holdChild = proc;
          return proc;
        },
      },
    );

    // Wait a tick for activeRun to register
    await new Promise(r => setTimeout(r, 10));

    // Concurrent run for another agent must be rejected with 409
    await expect(
      runAgentTurn(
        { agent: 'nanobot', prompt: 'Hello' },
        { rootDir: tmpRoot, gatewayPort: 3001, getApiKey: () => 'freellmapi-secret-key-999' },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'agent_busy' });

    // Complete first turn with an OpenCode sessionID
    holdChild!.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({ type: 'text', sessionID: 'ses_persisted_1', part: { text: 'Stored alpha=42' } })}\n`,
      ),
    );
    holdChild!.emit('close', 0, null);

    const turn1 = await firstPromise;
    expect(turn1.reply).toBe('Stored alpha=42');
    expect(turn1.session.externalSessionId).toBe('ses_persisted_1');

    // Second turn reuses the same sessionKey and passes --session ses_persisted_1
    const turn2 = await runAgentTurn(
      { agent: 'opencode', prompt: 'What is alpha?', sessionKey: turn1.session.sessionKey },
      {
        rootDir: tmpRoot,
        gatewayPort: 3001,
        getApiKey: () => 'freellmapi-secret-key-999',
        spawn: (command, args) => {
          invocations.push({ command, args });
          const proc = new FakeProcess();
          queueMicrotask(() => {
            proc.stdout.emit(
              'data',
              Buffer.from(`${JSON.stringify({ type: 'text', sessionID: 'ses_persisted_1', part: { text: '42' } })}\n`),
            );
            proc.emit('close', 0, null);
          });
          return proc;
        },
      },
    );

    expect(invocations[1].args).toContain('--session');
    expect(invocations[1].args).toContain('ses_persisted_1');
    expect(turn2.session.messages).toHaveLength(4);

    const cleared = resetAgentMemory('opencode', tmpRoot);
    expect(cleared.clearedSessions).toBe(1);
  });

  it('builds valid non-interactive invocations and redacts secrets from output', () => {
    const nbPaths = getAgentPaths('nanobot', tmpRoot);
    const inv = buildAgentInvocation('nanobot', nbPaths, {
      prompt: 'hi',
      sessionKey: 'web:nanobot:1',
      externalSessionId: null,
      model: 'auto',
    });
    expect(inv.command).toBe('nanobot');
    expect(inv.args).toEqual(expect.arrayContaining(['agent', '--classic', '--no-markdown', '--no-logs', '-s', 'web:nanobot:1']));

    const redacted = redactAgentText('key=freellmapi-abc123456 and enc=' + 'a'.repeat(64), 'freellmapi-abc123456');
    expect(redacted).not.toContain('freellmapi-abc123456');
    expect(redacted).not.toContain('a'.repeat(64));
  });
});
