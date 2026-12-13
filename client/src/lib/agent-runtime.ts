import { apiFetch } from './api'

export const AGENT_IDS = ['opencode', 'picoclaw', 'nanobot'] as const
export type AgentId = (typeof AGENT_IDS)[number]
export type PlaygroundMode = 'chat' | 'agent'

export const PLAYGROUND_MODE_KEY = 'playground.mode'
export const PLAYGROUND_AGENT_KEY = 'playground.agent'
export const PLAYGROUND_AGENT_SESSION_KEY = 'playground.agentSessionId'

export interface AgentToolEvent {
  tool: string
  status: string
  title?: string
}

export interface AgentMessage {
  role: 'user' | 'assistant'
  content: string
  isError?: boolean
  reasoning?: string
  toolEvents?: AgentToolEvent[]
  meta?: {
    agent: AgentId
    model?: string
    durationMs?: number
  }
}

export interface AgentSessionSummary {
  id: number
  agent: AgentId
  sessionKey: string
  title: string
  model: string | null
  messageCount: number
  createdAt: number
  updatedAt: number
}

export interface AgentSession extends Omit<AgentSessionSummary, 'messageCount'> {
  externalSessionId: string | null
  messages: AgentMessage[]
  memorySummary: string | null
}

export interface AgentBinaryStatus {
  id: AgentId
  name: string
  command: string
  installed: boolean
  version: string | null
  memorySupported: boolean
  active: boolean
}

export interface ActiveAgentRun {
  runId: string
  agent: AgentId
  sessionKey: string
  startedAt: number
  pid: number | null
}

export interface AgentRuntimeStatus {
  activeRun: ActiveAgentRun | null
  agents: AgentBinaryStatus[]
  timeoutMs: number
}

export interface AgentRunResult {
  session: AgentSession
  reply: string
  reasoning?: string
  toolEvents?: AgentToolEvent[]
  durationMs: number
  memoryPersisted: boolean
}

export function isAgentId(value: string | null | undefined): value is AgentId {
  return value === 'opencode' || value === 'picoclaw' || value === 'nanobot'
}

export function readInitialPlaygroundMode(): PlaygroundMode {
  if (typeof window === 'undefined') return 'chat'
  try {
    const param = new URLSearchParams(window.location.search).get('mode')
    if (param === 'agent' || param === 'chat') return param
    return localStorage.getItem(PLAYGROUND_MODE_KEY) === 'agent' ? 'agent' : 'chat'
  } catch {
    return 'chat'
  }
}

export function readInitialAgentId(): AgentId {
  if (typeof window === 'undefined') return 'opencode'
  try {
    const param = new URLSearchParams(window.location.search).get('agent')
    if (isAgentId(param)) return param
    const stored = localStorage.getItem(PLAYGROUND_AGENT_KEY)
    return isAgentId(stored) ? stored : 'opencode'
  } catch {
    return 'opencode'
  }
}

export function getAgentStatus(): Promise<AgentRuntimeStatus> {
  return apiFetch('/api/agents/status')
}

export function listAgentSessions(agent?: AgentId): Promise<{ sessions: AgentSessionSummary[] }> {
  const qs = agent ? `?agent=${encodeURIComponent(agent)}` : ''
  return apiFetch(`/api/agents/sessions${qs}`)
}

export function getAgentSession(id: number): Promise<{ session: AgentSession }> {
  return apiFetch(`/api/agents/sessions/${id}`)
}

export function deleteAgentSession(id: number): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/agents/sessions/${id}`, { method: 'DELETE' })
}

export function runAgentPrompt(payload: {
  agent: AgentId
  prompt: string
  sessionKey?: string
  model?: string
}): Promise<AgentRunResult> {
  return apiFetch('/api/agents/run', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function stopAgentRun(): Promise<{ stopped: boolean; run: ActiveAgentRun | null }> {
  return apiFetch('/api/agents/stop', { method: 'POST' })
}

export function resetAgentMemory(agent: AgentId): Promise<{ reset: boolean; agent: AgentId; clearedSessions: number }> {
  return apiFetch(`/api/agents/${encodeURIComponent(agent)}/reset-memory`, { method: 'POST' })
}
