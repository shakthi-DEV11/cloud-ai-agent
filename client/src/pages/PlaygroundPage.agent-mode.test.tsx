// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
  client.setQueryData(['agent-runtime-status'], {
    activeRun: null,
    timeoutMs: 120000,
    agents: [
      { id: 'opencode', name: 'OpenCode', command: 'opencode', installed: true, version: '2.5.1', memorySupported: true, active: false },
      { id: 'picoclaw', name: 'PicoClaw', command: 'picoclaw', installed: true, version: 'v0.3.1', memorySupported: true, active: false },
      { id: 'nanobot', name: 'Nanobot', command: 'nanobot', installed: true, version: '0.5.0', memorySupported: true, active: false },
    ],
  })
  client.setQueryData(['agent-sessions', 'picoclaw'], { sessions: [] })
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string | URL) => {
    if (String(url).includes('/api/agents/run')) {
      return Response.json({
        reply: 'PicoClaw reply ok',
        durationMs: 42,
        memoryPersisted: true,
        session: {
          id: 1,
          agent: 'picoclaw',
          sessionKey: 'web:picoclaw:1',
          externalSessionId: null,
          title: 'Hello PicoClaw',
          model: 'auto',
          memorySummary: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [
            { role: 'user', content: 'Hello PicoClaw' },
            { role: 'assistant', content: 'PicoClaw reply ok', meta: { agent: 'picoclaw', model: 'auto', durationMs: 42 } },
          ],
        },
      })
    }
    return Response.json({})
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Playground Chat Mode & Agent Mode', () => {
  it('switches to Agent Mode, selects PicoClaw, and dispatches a turn', async () => {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
      </QueryClientProvider>,
    ))

    const agentTab = [...container.querySelectorAll('button[role="tab"]')]
      .find(el => el.textContent?.includes(en.agentMode.agentMode)) as HTMLButtonElement
    expect(agentTab).toBeDefined()
    await act(async () => agentTab.click())

    const picoclawRadio = [...container.querySelectorAll('button[role="radio"]')]
      .find(el => el.textContent?.includes('PicoClaw')) as HTMLButtonElement
    expect(picoclawRadio).toBeDefined()
    await act(async () => picoclawRadio.click())

    const textarea = container.querySelector('textarea')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(textarea, 'Hello PicoClaw')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const sendBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.send}"]`)!
    await act(async () => sendBtn.click())

    const runCall = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/api/agents/run'))
    expect(runCall).toBeDefined()
    expect(JSON.parse(String(runCall![1]!.body))).toMatchObject({ agent: 'picoclaw', prompt: 'Hello PicoClaw' })
    expect(container.textContent).toContain('PicoClaw reply ok')
  })
})
