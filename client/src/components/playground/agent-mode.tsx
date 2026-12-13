import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Bot,
  ChevronRight,
  CircleAlert,
  Cpu,
  Database,
  MessageSquare,
  RotateCcw,
  Send,
  Square,
  SquarePen,
  Trash2,
  Wrench,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Markdown } from '@/components/markdown'
import { CopyButton } from '@/components/copy-button'
import { ModelCombobox, type ModelComboOption } from '@/components/model-combobox'
import { useI18n } from '@/i18n'
import { toast } from '@/lib/toast'
import {
  AGENT_IDS,
  deleteAgentSession,
  getAgentSession,
  getAgentStatus,
  listAgentSessions,
  resetAgentMemory,
  runAgentPrompt,
  stopAgentRun,
  type AgentId,
  type AgentMessage,
  type AgentRuntimeStatus,
  type AgentSession,
  type AgentSessionSummary,
  type PlaygroundMode,
} from '@/lib/agent-runtime'

const AGENT_NAMES: Record<AgentId, string> = {
  opencode: 'OpenCode',
  picoclaw: 'PicoClaw',
  nanobot: 'Nanobot',
}

export function PlaygroundModeHeader({
  mode,
  onModeChange,
  selectedAgent,
  onSelectAgent,
  status,
}: {
  mode: PlaygroundMode
  onModeChange: (next: PlaygroundMode) => void
  selectedAgent: AgentId
  onSelectAgent: (agent: AgentId) => void
  status?: AgentRuntimeStatus
}) {
  const { t } = useI18n()

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card/50 px-3 py-2 sm:px-6">
      <div
        role="tablist"
        aria-label={t('agentMode.modeSwitchLabel')}
        className="inline-flex items-center rounded-xl border bg-muted/40 p-0.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'chat'}
          onClick={() => onModeChange('chat')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
            mode === 'chat'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <MessageSquare className="size-3.5" />
          <span>{t('agentMode.chatMode')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'agent'}
          onClick={() => onModeChange('agent')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
            mode === 'agent'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Bot className="size-3.5" />
          <span>{t('agentMode.agentMode')}</span>
        </button>
      </div>

      {mode === 'agent' && (
        <div
          role="radiogroup"
          aria-label={t('agentMode.selectAgent')}
          className="flex flex-wrap items-center gap-1.5"
        >
          {AGENT_IDS.map(id => {
            const info = status?.agents?.find(a => a.id === id)
            const isSelected = selectedAgent === id
            const isRunning = status?.activeRun?.agent === id
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => onSelectAgent(id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                  isSelected
                    ? 'border-foreground/30 bg-background text-foreground shadow-xs'
                    : 'border-transparent bg-muted/40 text-muted-foreground hover:text-foreground'
                }`}
              >
                <span
                  className={`size-1.5 rounded-full ${
                    isRunning
                      ? 'animate-pulse bg-sky-500'
                      : info?.installed === true
                        ? 'bg-emerald-500'
                        : info?.installed === false
                          ? 'bg-amber-500'
                          : 'bg-muted-foreground/40'
                  }`}
                />
                <span>{AGENT_NAMES[id]}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function AgentModePanel({
  selectedAgent,
  modelOptions,
  selectedModel,
  onSelectModel,
}: {
  selectedAgent: AgentId
  modelOptions: ModelComboOption[]
  selectedModel: string
  onSelectModel: (value: string) => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [activeSession, setActiveSession] = useState<AgentSession | null>(null)
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [prompt, setPrompt] = useState('')
  const [running, setRunning] = useState(false)
  const [armedReset, setArmedReset] = useState(false)
  const [showReasoningIdx, setShowReasoningIdx] = useState<Record<number, boolean>>({})
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches,
  )
  const endRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const { data: status } = useQuery<AgentRuntimeStatus>({
    queryKey: ['agent-runtime-status'],
    queryFn: getAgentStatus,
    refetchInterval: running ? 2_000 : 15_000,
  })

  const { data: sessionsData } = useQuery<{ sessions: AgentSessionSummary[] }>({
    queryKey: ['agent-sessions', selectedAgent],
    queryFn: () => listAgentSessions(selectedAgent),
  })
  const sessions = sessionsData?.sessions ?? []

  // Reset active transcript view when switching between OpenCode / PicoClaw / Nanobot.
  useEffect(() => {
    setActiveSession(null)
    setMessages([])
    setArmedReset(false)
    setShowReasoningIdx({})
  }, [selectedAgent])

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages.length, running])

  const selectedAgentInfo = status?.agents?.find(a => a.id === selectedAgent)
  const busyOtherAgent = status?.activeRun && status.activeRun.agent !== selectedAgent
    ? status.activeRun
    : null

  // Exclude 'fusion' since external agent CLIs speak standard OpenAI /v1/chat/completions.
  const agentModelOptions = modelOptions.filter(o => o.value !== 'fusion')
  const effectiveModel = selectedModel === 'fusion' ? 'auto' : selectedModel

  const refreshAgentQueries = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent-runtime-status'] })
    void queryClient.invalidateQueries({ queryKey: ['agent-sessions', selectedAgent] })
  }

  const handleSelectSession = async (summary: AgentSessionSummary) => {
    try {
      const { session } = await getAgentSession(summary.id)
      setActiveSession(session)
      setMessages(session.messages)
      setShowReasoningIdx({})
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleNewSession = () => {
    setActiveSession(null)
    setMessages([])
    setShowReasoningIdx({})
    inputRef.current?.focus()
  }

  const handleDeleteSession = async (id: number) => {
    try {
      await deleteAgentSession(id)
      if (activeSession?.id === id) {
        setActiveSession(null)
        setMessages([])
      }
      refreshAgentQueries()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleResetMemory = async () => {
    if (!armedReset) {
      setArmedReset(true)
      return
    }
    setArmedReset(false)
    try {
      await resetAgentMemory(selectedAgent)
      setActiveSession(null)
      setMessages([])
      refreshAgentQueries()
      toast.success(t('agentMode.memoryCleared', { agent: AGENT_NAMES[selectedAgent] }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleStop = async () => {
    try {
      await stopAgentRun()
      refreshAgentQueries()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSend = async () => {
    const clean = prompt.trim()
    if (!clean || running) return

    const optimisticUser: AgentMessage = { role: 'user', content: clean }
    setMessages(prev => [...prev, optimisticUser])
    setPrompt('')
    setRunning(true)
    setArmedReset(false)

    try {
      const result = await runAgentPrompt({
        agent: selectedAgent,
        prompt: clean,
        sessionKey: activeSession?.sessionKey,
        model: effectiveModel,
      })
      setActiveSession(result.session)
      setMessages(result.session.messages)
      refreshAgentQueries()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setMessages(prev => [
        ...prev,
        {
          role: 'assistant',
          content: message,
          isError: true,
          meta: { agent: selectedAgent, model: effectiveModel },
        },
      ])
      refreshAgentQueries()
    } finally {
      setRunning(false)
      setTimeout(() => inputRef.current?.focus(), 0)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Collapsible agent session & memory sidebar */}
      <aside
        className={`shrink-0 flex-col border-e bg-card transition-all duration-200 ${
          sidebarOpen ? 'flex w-56 sm:w-64' : 'hidden lg:flex lg:w-11'
        }`}
      >
        {!sidebarOpen ? (
          <div className="flex flex-col items-center gap-1 py-3">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setSidebarOpen(true)}
              aria-label={t('playgroundSessions.showSidebar')}
              title={t('playgroundSessions.showSidebar')}
            >
              <ChevronRight className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={handleNewSession}
              aria-label={t('agentMode.newSession')}
              title={t('agentMode.newSession')}
            >
              <SquarePen className="size-4" />
            </Button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between gap-2 border-b px-3 py-2.5">
              <span className="text-xs font-medium">{t('agentMode.sessionsTitle')}</span>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={handleNewSession}
                  aria-label={t('agentMode.newSession')}
                  title={t('agentMode.newSession')}
                >
                  <SquarePen className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setSidebarOpen(false)}
                  aria-label={t('playgroundSessions.hideSidebar')}
                  title={t('playgroundSessions.hideSidebar')}
                >
                  <ChevronRight className="size-3.5 rotate-180" />
                </Button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {sessions.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">{t('agentMode.noSessions')}</p>
              ) : (
                <ul className="space-y-0.5">
                  {sessions.map(s => {
                    const selected = activeSession?.id === s.id
                    return (
                      <li
                        key={s.id}
                        className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs ${
                          selected ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void handleSelectSession(s)}
                          className="min-w-0 flex-1 truncate text-left"
                        >
                          {s.title || s.sessionKey}
                        </button>
                        <button
                          type="button"
                          aria-label={t('common.delete')}
                          onClick={() => void handleDeleteSession(s.id)}
                          className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-destructive"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            <div className="border-t p-2.5">
              <Button
                variant={armedReset ? 'destructive' : 'outline'}
                size="sm"
                className="w-full justify-center gap-1.5 text-xs"
                onClick={() => void handleResetMemory()}
                disabled={running}
              >
                <RotateCcw className="size-3.5" />
                <span>{armedReset ? t('agentMode.confirmResetMemory') : t('agentMode.resetMemory')}</span>
              </Button>
            </div>
          </div>
        )}
      </aside>

      {/* Main Agent Conversation Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Agent Status & Controls Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            {!sidebarOpen && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs lg:hidden"
                onClick={() => setSidebarOpen(true)}
              >
                {t('agentMode.sessionsTitle')}
              </Button>
            )}
            <Badge variant="outline" className="gap-1 font-normal">
              <Cpu className="size-3" />
              <span>{AGENT_NAMES[selectedAgent]}</span>
              {selectedAgentInfo?.version && (
                <span className="text-muted-foreground">· {selectedAgentInfo.version}</span>
              )}
            </Badge>
            <Badge variant="outline" className="gap-1 font-normal text-emerald-600 dark:text-emerald-400">
              <Database className="size-3" />
              <span>{t('agentMode.memoryActive')}</span>
            </Badge>
            {selectedAgentInfo?.installed === false && (
              <Badge variant="outline" className="border-amber-500/40 text-amber-600 dark:text-amber-400">
                {t('agentMode.notInstalled')}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="w-44 sm:w-56">
              <ModelCombobox
                value={effectiveModel}
                options={agentModelOptions}
                onSelect={onSelectModel}
                ariaLabel={t('playground.selectModel')}
                placeholder={t('playground.searchModels')}
                emptyText={t('playground.noModelsFound')}
                triggerClassName="h-7 text-xs"
              />
            </div>
            {(running || status?.activeRun) && (
              <Button
                variant="destructive"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={() => void handleStop()}
              >
                <Square className="size-3" />
                <span>{t('agentMode.stop')}</span>
              </Button>
            )}
          </div>
        </div>

        {busyOtherAgent && (
          <div className="mx-3 mt-3 flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300 sm:mx-6">
            <span>
              {t('agentMode.busyBanner', { agent: AGENT_NAMES[busyOtherAgent.agent] })}
            </span>
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => void handleStop()}>
              {t('agentMode.stop')}
            </Button>
          </div>
        )}

        {/* Transcript */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mx-auto w-full max-w-3xl space-y-4">
            {messages.length === 0 ? (
              <div className="flex min-h-[260px] items-center justify-center text-center">
                <div className="max-w-md space-y-2">
                  <p className="text-base font-medium">
                    {t('agentMode.emptyTitle', { agent: AGENT_NAMES[selectedAgent] })}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t('agentMode.emptyDescription', { agent: AGENT_NAMES[selectedAgent] })}
                  </p>
                </div>
              </div>
            ) : (
              messages.map((msg, i) => (
                <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div className={`flex flex-col gap-1.5 ${msg.role === 'user' ? 'max-w-[85%] items-end' : 'w-full items-start'}`}>
                    <div
                      className={`group relative text-sm leading-relaxed ${
                        msg.role === 'user'
                          ? 'rounded-2xl bg-primary px-4 py-2.5 text-primary-foreground'
                          : msg.isError
                            ? 'w-full rounded-2xl border border-destructive/25 bg-destructive/10 px-4 py-2.5 text-destructive'
                            : 'w-full'
                      }`}
                    >
                      {msg.isError ? (
                        <div className="flex items-start gap-2">
                          <CircleAlert className="mt-0.5 size-4 shrink-0" />
                          <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                        </div>
                      ) : msg.role === 'assistant' ? (
                        <>
                          {msg.reasoning && (
                            <div className="mb-2">
                              <button
                                type="button"
                                onClick={() => setShowReasoningIdx(prev => ({ ...prev, [i]: !prev[i] }))}
                                className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground hover:text-foreground"
                              >
                                <ChevronRight className={`size-3 transition-transform ${showReasoningIdx[i] ? 'rotate-90' : ''}`} />
                                <span>{showReasoningIdx[i] ? t('common.hide') : t('common.show')}</span>
                              </button>
                              {showReasoningIdx[i] && (
                                <div className="mt-1 whitespace-pre-wrap border-l border-border/60 pl-2.5 text-xs text-muted-foreground">
                                  {msg.reasoning}
                                </div>
                              )}
                            </div>
                          )}
                          {msg.toolEvents && msg.toolEvents.length > 0 && (
                            <div className="mb-2 flex flex-wrap gap-1.5">
                              {msg.toolEvents.map((ev, idx) => (
                                <Badge key={idx} variant="outline" className="gap-1 font-mono text-[10px]">
                                  <Wrench className="size-2.5" />
                                  <span>{ev.tool}</span>
                                  <span className="opacity-70">({ev.status})</span>
                                </Badge>
                              ))}
                            </div>
                          )}
                          <Markdown>{msg.content}</Markdown>
                        </>
                      ) : (
                        <div className="whitespace-pre-wrap">{msg.content}</div>
                      )}

                      {msg.meta && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] opacity-70 tabular-nums">
                          <span>{AGENT_NAMES[msg.meta.agent]}</span>
                          {msg.meta.model && <span className="font-mono">· {msg.meta.model}</span>}
                          {msg.meta.durationMs != null && <span>· {msg.meta.durationMs} ms</span>}
                          {msg.role === 'assistant' && !msg.isError && msg.content && (
                            <CopyButton
                              text={msg.content}
                              label={t('playground.copyReply')}
                              className="size-5 border-0 bg-transparent opacity-60 hover:opacity-100"
                            />
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}

            {running && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="size-2 animate-pulse rounded-full bg-sky-500" />
                <span>{t('agentMode.running', { agent: AGENT_NAMES[selectedAgent] })}</span>
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>

        {/* Prompt Composer */}
        <div className="mx-auto w-full max-w-3xl px-3 pb-4 pt-1 sm:px-6">
          <div className="flex items-end gap-2 rounded-2xl border bg-card p-2 shadow-xs">
            <textarea
              ref={inputRef}
              rows={2}
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleSend()
                }
              }}
              placeholder={t('agentMode.inputPlaceholder', { agent: AGENT_NAMES[selectedAgent] })}
              disabled={running}
              className="min-h-[44px] max-h-40 flex-1 resize-y bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground disabled:opacity-60"
            />
            {running ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="shrink-0 gap-1"
                onClick={() => void handleStop()}
              >
                <Square className="size-3.5" />
                <span>{t('agentMode.stop')}</span>
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                className="shrink-0 gap-1"
                disabled={!prompt.trim() || !!busyOtherAgent}
                onClick={() => void handleSend()}
                aria-label={t('playground.send')}
              >
                <Send className="size-3.5" />
                <span>{t('playground.send')}</span>
              </Button>
            )}
          </div>
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            {t('agentMode.isolationHint')}
          </p>
        </div>
      </div>
    </div>
  )
}
