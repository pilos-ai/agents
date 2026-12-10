import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Fake `ws`: records the frames the desktop sends and lets the test play the relay.
const { sockets, FakeSocket } = vi.hoisted(() => {
  const sockets: any[] = []
  class FakeSocket {
  static OPEN = 1
  readyState = 0
  sent: any[] = []
  private handlers: Record<string, Array<(...a: any[]) => void>> = {}
  constructor(public url: string) {
    sockets.push(this)
  }
  on(event: string, fn: (...a: any[]) => void) {
    ;(this.handlers[event] ||= []).push(fn)
    return this
  }
  emit(event: string, ...args: any[]) {
    for (const fn of this.handlers[event] || []) fn(...args)
  }
  removeAllListeners() {
    this.handlers = {}
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.readyState = 3
  }
  open() {
    this.readyState = 1
    this.emit('open')
  }
  receive(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)))
  }
}
  return { sockets, FakeSocket }
})
vi.mock('ws', () => ({ default: FakeSocket }))
// Collaborators are passed in as fakes; keep their real modules (and the
// native/electron deps they pull in) out of this test.
vi.mock('electron', () => ({ app: { isPackaged: true }, BrowserWindow: class {} }))
vi.mock('./settings-store', () => ({ SettingsStore: class {} }))
vi.mock('../core/claude-process', () => ({ ClaudeProcess: class {} }))
vi.mock('../core/database', () => ({ Database: class {} }))

import { RelayClient, relayCredential, REMOTE_PERMISSION_MODE } from './relay-client'

function makeClient(stored: Record<string, unknown>) {
  const settings = {
    data: { machineId: 'desktop-machine-1', ...stored } as Record<string, unknown>,
    get(key: string) {
      return this.data[key] ?? null
    },
    set(key: string, value: unknown) {
      this.data[key] = value
    },
  }
  const claudeProcess = {
    onEvent: vi.fn(),
    hasSession: vi.fn(() => false),
    startSession: vi.fn(async (_id: string, _opts: Record<string, unknown>) => 'cli-session-1'),
    sendMessage: vi.fn(),
  }
  const database = {
    getConversationCliSessionId: vi.fn(() => null),
    updateConversationCliSessionId: vi.fn(),
    saveMessage: vi.fn(),
    getConversation: vi.fn(() => ({ project_path: '/tmp/project' })),
  }
  const mainWindow = { isDestroyed: () => false, webContents: { send: vi.fn() } }
  const client = new RelayClient(mainWindow as any, settings as any, claudeProcess as any, database as any)
  return { client, claudeProcess }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  sockets.length = 0
})

describe('relayCredential', () => {
  it('never offers a bare email', () => {
    expect(relayCredential(null, { email: 'victim@example.com' } as any)).toBeNull()
  })
  it('prefers a licence key, then the account token', () => {
    expect(relayCredential('PILOS-KEY', { token: 'jwt' })).toEqual({ licenseKey: 'PILOS-KEY' })
    expect(relayCredential('', { token: 'jwt' })).toEqual({ accountToken: 'jwt' })
    expect(relayCredential(undefined, { token: '' })).toBeNull()
  })
})

describe('RelayClient auth frame', () => {
  it('sends the account session token, not the email', () => {
    const { client } = makeClient({ pilos_auth: { email: 'me@example.com', token: 'signed.jwt.token' } })
    client.connect()
    sockets[0].open()

    const auth = sockets[0].sent[0]
    expect(auth).toMatchObject({ type: 'auth', role: 'desktop', accountToken: 'signed.jwt.token' })
    expect(auth).not.toHaveProperty('accountEmail')
    expect(JSON.stringify(auth)).not.toContain('me@example.com')
    client.disconnect()
  })

  it('does not connect with only an email (signed-out or pre-token session)', () => {
    const { client } = makeClient({ pilos_auth: { email: 'me@example.com' } })
    client.connect()
    expect(sockets).toHaveLength(0)
  })

  it('stops reconnecting when the relay refuses the credential', () => {
    vi.useFakeTimers()
    try {
      const { client } = makeClient({ pilos_auth: { token: 'expired' } })
      client.connect()
      sockets[0].open()
      sockets[0].emit('close', 4004, Buffer.from('Session expired'))
      vi.advanceTimersByTime(60_000)
      expect(sockets).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('sessions started from a phone never bypass permissions', () => {
  it('claude:startSession forces supervised mode even if the phone asks for bypass', async () => {
    const { client, claudeProcess } = makeClient({ pilos_auth: { token: 't' } })
    client.connect()
    sockets[0].open()
    sockets[0].receive({
      jsonrpc: '2.0',
      id: 1,
      method: 'claude:startSession',
      params: ['conv-1', { prompt: 'hi', permissionMode: 'bypass', appendSystemPrompt: 'x' }],
    })
    await flush()

    expect(REMOTE_PERMISSION_MODE).not.toBe('bypass')
    const opts = claudeProcess.startSession.mock.calls[0][1] as Record<string, unknown>
    expect(opts.permissionMode).toBe(REMOTE_PERMISSION_MODE)
    expect(opts).not.toHaveProperty('appendSystemPrompt')
    client.disconnect()
  })

  it('claude:sendMessage auto-start uses supervised mode', async () => {
    const { client, claudeProcess } = makeClient({ pilos_auth: { token: 't' } })
    client.connect()
    sockets[0].open()
    sockets[0].receive({ jsonrpc: '2.0', id: 2, method: 'claude:sendMessage', params: ['conv-1', 'run ls'] })
    await flush()

    const opts = claudeProcess.startSession.mock.calls[0][1] as Record<string, unknown>
    expect(opts.permissionMode).toBe(REMOTE_PERMISSION_MODE)
    client.disconnect()
  })
})
