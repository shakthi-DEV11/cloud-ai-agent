import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  AGENT_IDS,
  AgentRuntimeError,
  deleteAgentSession,
  getAgentRuntimeStatus,
  getAgentSessionById,
  isAgentId,
  listAgentSessions,
  resetAgentMemory,
  runAgentTurn,
  stopActiveAgentRun,
} from '../services/agent-runtime.js';

export const agentsRouter = Router();

const MAX_PROMPT_CHARS = 32_000;

const runSchema = z.object({
  agent: z.enum(AGENT_IDS),
  prompt: z.string().trim().min(1, 'Prompt is required').max(MAX_PROMPT_CHARS, `Prompt exceeds ${MAX_PROMPT_CHARS} characters`),
  sessionKey: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9:_-]+$/, 'Invalid session key format').optional(),
  model: z.string().trim().min(1).max(200).optional(),
}).strict();

function parsePositiveId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function handleAgentError(err: unknown, res: Response): void {
  if (err instanceof AgentRuntimeError) {
    res.status(err.statusCode).json({
      error: { message: err.message, type: err.code },
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Agent runtime error';
  res.status(500).json({
    error: { message, type: 'internal_error' },
  });
}

// Runtime availability + active-run state. Never returns credentials or secrets.
agentsRouter.get('/status', async (_req: Request, res: Response) => {
  try {
    const status = await getAgentRuntimeStatus();
    res.json(status);
  } catch (err) {
    handleAgentError(err, res);
  }
});

// List persisted agent sessions (optionally filtered by ?agent=opencode|picoclaw|nanobot).
agentsRouter.get('/sessions', (req: Request, res: Response) => {
  const agentParam = typeof req.query.agent === 'string' ? req.query.agent.trim() : undefined;
  if (agentParam !== undefined && !isAgentId(agentParam)) {
    res.status(400).json({ error: { message: 'Invalid agent parameter', type: 'invalid_request_error' } });
    return;
  }
  const sessions = listAgentSessions(agentParam);
  res.json({ sessions });
});

agentsRouter.get('/sessions/:id', (req: Request, res: Response) => {
  const id = parsePositiveId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { message: 'Invalid session id', type: 'invalid_request_error' } });
    return;
  }
  const session = getAgentSessionById(id);
  if (!session) {
    res.status(404).json({ error: { message: 'Agent session not found', type: 'not_found' } });
    return;
  }
  res.json({ session });
});

agentsRouter.delete('/sessions/:id', (req: Request, res: Response) => {
  const id = parsePositiveId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { message: 'Invalid session id', type: 'invalid_request_error' } });
    return;
  }
  try {
    const deleted = deleteAgentSession(id);
    if (!deleted) {
      res.status(404).json({ error: { message: 'Agent session not found', type: 'not_found' } });
      return;
    }
    res.json({ deleted: true });
  } catch (err) {
    handleAgentError(err, res);
  }
});

// On-demand single-active-agent execution.
agentsRouter.post('/run', async (req: Request, res: Response) => {
  const parsed = runSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(i => i.message).slice(0, 3).join(', ');
    res.status(400).json({
      error: { message: detail || 'Invalid agent run request', type: 'invalid_request_error' },
    });
    return;
  }

  try {
    const result = await runAgentTurn(parsed.data);
    res.json(result);
  } catch (err) {
    handleAgentError(err, res);
  }
});

// Terminate the currently active agent process (if any).
agentsRouter.post('/stop', (_req: Request, res: Response) => {
  res.json(stopActiveAgentRun());
});

// Reset all persisted sessions and workspace memory for one agent.
agentsRouter.post('/:agent/reset-memory', (req: Request, res: Response) => {
  const agentParam = typeof req.params.agent === 'string' ? req.params.agent.trim() : '';
  if (!isAgentId(agentParam)) {
    res.status(400).json({ error: { message: 'Unknown agent id', type: 'invalid_request_error' } });
    return;
  }
  try {
    const result = resetAgentMemory(agentParam);
    res.json({ reset: true, agent: agentParam, ...result });
  } catch (err) {
    handleAgentError(err, res);
  }
});
