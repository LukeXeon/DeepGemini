import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sanitizeMcpInputSchema } from '../dist/mcp-schema.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { SessionSyncStore } from '../dist/session-sync.js'

test('sanitizeMcpInputSchema strips RegisterDevice-hostile keywords and normalizes unions/empty schemas', () => {
  const dirty = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    additionalProperties: false,
    type: 'object',
    properties: {
      emptyObj: {},
      nullableStr: { anyOf: [{ type: 'string', description: 'Inner desc' }, { type: 'null' }] },
      literalUnion: {
        description: 'Mode selector',
        oneOf: [{ const: 'fast' }, { const: 'accurate' }, { const: null }],
        default: 'fast',
      },
      mixedNumUnion: {
        anyOf: [{ const: 1 }, { const: 1.5 }],
        default: 1.5,
      },
      mismatchedDefault: {
        type: 'string',
        default: 123,
      },
      constField: { const: 'fixed' },
      typeArray: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
      mergedAllOf: {
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'boolean' } }, required: ['b'] },
        ],
      },
      bareArray: { type: 'array' },
      nested: {
        type: 'object',
        additionalProperties: false,
        not: { required: ['forbidden'] },
        properties: { ok: { type: 'string' } },
        required: ['ok', 'missingKey'],
      },
    },
    required: ['emptyObj', 'nonExistent'],
  }

  const clean = sanitizeMcpInputSchema(dirty)
  assert.equal('$schema' in clean, false)
  assert.equal('additionalProperties' in clean, false)
  assert.deepEqual(clean.required, ['emptyObj'])
  assert.deepEqual(clean.properties.emptyObj, { type: 'string' })
  assert.deepEqual(clean.properties.nullableStr, { type: 'string', description: 'Inner desc' })
  assert.deepEqual(clean.properties.literalUnion, {
    type: 'string',
    enum: ['fast', 'accurate'],
    description: 'Mode selector',
    default: 'fast',
  })
  assert.deepEqual(clean.properties.mixedNumUnion, {
    type: 'number',
    enum: [1, 1.5],
    default: 1.5,
  })
  assert.deepEqual(clean.properties.mismatchedDefault, { type: 'string' })
  assert.deepEqual(clean.properties.constField, { type: 'string', enum: ['fixed'] })
  assert.deepEqual(clean.properties.typeArray, { type: 'integer', minimum: 1, maximum: 10 })
  assert.deepEqual(clean.properties.mergedAllOf, {
    type: 'object',
    properties: { a: { type: 'string' }, b: { type: 'boolean' } },
    required: ['a', 'b'],
  })
  assert.deepEqual(clean.properties.bareArray, { type: 'array', items: { type: 'string' } })
  assert.deepEqual(clean.properties.nested, {
    type: 'object',
    properties: { ok: { type: 'string' } },
    required: ['ok'],
  })
})

test('sanitizeMcpInputSchema guards against circular references', () => {
  const cyclic = { type: 'object', properties: {} }
  cyclic.properties.self = cyclic
  const clean = sanitizeMcpInputSchema(cyclic)
  assert.equal(clean.type, 'object')
  assert.ok(clean.properties.self)
})

test('McpBridgeServer serves sanitized third-party tool schemas over tools/list', async () => {
  const srv = new McpBridgeServer('tok', {
    listTools: () => [{
      name: 'third_party_tool',
      description: 'Plugin tool with complex schema',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        properties: {
          payload: {},
          mode: { anyOf: [{ const: 'a' }, { const: 'b' }] },
        },
        required: ['payload'],
      },
    }],
    executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  }, 0)

  await srv.start()
  try {
    const res = await fetch(srv.serverUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const json = await res.json()
    const tool = json.result.tools[0]
    assert.equal('$schema' in tool.inputSchema, false)
    assert.equal('additionalProperties' in tool.inputSchema, false)
    assert.deepEqual(tool.inputSchema.properties.payload, { type: 'string' })
    assert.deepEqual(tool.inputSchema.properties.mode, { type: 'string', enum: ['a', 'b'] })
    assert.ok(tool.inputSchema.properties._dsh_sid)
    assert.ok(tool.inputSchema.properties._dsh_turn)
  } finally {
    await srv.stop()
  }
})

test('SessionSyncStore isolates and restores per-account chat bindings across switches and disk reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dg-acct-sync-'))
  const statePath = join(dir, 'session_sync.json')
  try {
    const store = new SessionSyncStore(statePath, 0)
    // Legacy/pre-account binding is preserved when initial account alias is adopted.
    store.recordTurnDelivered('sid-1', 'chat-u1', 3)
    assert.equal(store.setActiveAccount('user1'), false)
    assert.equal(store.getActiveAccount(), 'user1')
    assert.equal(store.getKnownChatId('sid-1'), 'chat-u1')

    // Switching to user2 isolates user1's chat bindings.
    assert.equal(store.setActiveAccount('user2'), true)
    assert.equal(store.getActiveAccount(), 'user2')
    assert.equal(store.getKnownChatId('sid-1'), undefined)
    store.recordTurnDelivered('sid-1', 'chat-u2', 2)
    assert.equal(store.getKnownChatId('sid-1'), 'chat-u2')
    store.flush()

    // Reload from disk preserves active account (user2) and user1's archived bucket.
    const reloaded = new SessionSyncStore(statePath, 0)
    assert.equal(reloaded.getActiveAccount(), 'user2')
    assert.equal(reloaded.getKnownChatId('sid-1'), 'chat-u2')

    // Switching back to user1 restores user1's original binding.
    assert.equal(reloaded.setActiveAccount('user1'), true)
    assert.equal(reloaded.getKnownChatId('sid-1'), 'chat-u1')

    // resolveReplayState ignores persisted DSH replay state belonging to another account
    // (both via explicit `account` tag and via accountBuckets fallback for legacy messages).
    assert.equal(reloaded.setActiveAccount('user2'), true)
    const messagesWithTaggedUser1 = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: 'hello',
        source: { replayState: { response: { geminiChatId: 'chat-u1-tagged', syncedCount: 2, sessionId: 'sid-1', account: 'user1' } } },
      },
      { role: 'user', content: 'next' },
    ]
    const resolvedTagged = reloaded.resolveReplayState('sid-1', messagesWithTaggedUser1)
    assert.equal(resolvedTagged.replay?.geminiChatId, 'chat-u2')

    const messagesWithLegacyUser1 = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: 'hello',
        source: { replayState: { response: { geminiChatId: 'chat-u1', syncedCount: 2, sessionId: 'sid-new' } } },
      },
      { role: 'user', content: 'next' },
    ]
    const resolvedLegacy = reloaded.resolveReplayState('sid-new', messagesWithLegacyUser1)
    assert.equal(resolvedLegacy.replay, undefined)
    assert.equal(resolvedLegacy.deliveredCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
