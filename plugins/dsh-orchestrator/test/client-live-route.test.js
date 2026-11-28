import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function loadClientModule() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let factory
  const reactStub = {
    createElement: () => null,
    useReducer: (_reducer, init) => [init, () => {}],
    useEffect: () => {},
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          factory = entry.factory
        },
      },
    },
    JSON,
    Number,
    Array,
    Object,
    String,
    Set,
    Map,
    Promise,
    Error,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  assert.equal(typeof factory, 'function')
  return factory((id) => {
    if (id === 'react') return reactStub
    throw new Error(`unexpected require: ${id}`)
  })
}

const mod = loadClientModule()
const { applySessionModel, useModelDirectory, PATROL_COUNT } = mod.__test
const t = (key) => key

test('applySessionModel delegates to directory.select when available', async () => {
  const calls = []
  const directory = {
    select: async (selection) => {
      calls.push(selection)
      return { ok: true, value: undefined }
    },
  }

  const err1 = await applySessionModel({
    directory,
    sessionId: 'sess-1',
    route: { provider: 'sub2api', model: 'deepseek-v4.1-flash-free', effort: 'low' },
    t,
  })
  assert.equal(err1, null)
  assert.deepEqual(structuredClone(calls[0]), {
    provider: 'sub2api',
    model: 'deepseek-v4.1-flash-free',
    reasoningEffort: 'low',
  })

  const err2 = await applySessionModel({
    directory,
    sessionId: 'sess-1',
    route: { provider: 'octava', model: 'deepseek-v4-flash-uncensored', effort: '' },
    t,
  })
  assert.equal(err2, null)
  assert.deepEqual(structuredClone(calls[1]), {
    provider: 'octava',
    model: 'deepseek-v4-flash-uncensored',
  })
})

test('applySessionModel falls back to selectSessionModel RPC when directory is unavailable', async () => {
  const calls = []
  const err = await applySessionModel({
    directory: undefined,
    selectSessionModel: async (req) => {
      calls.push(req)
      return { ok: true }
    },
    sessionId: 'sess-2',
    route: { provider: 'octava', model: 'deepseek-v4-flash-uncensored', effort: '' },
    t,
  })
  assert.equal(err, null)
  assert.deepEqual(structuredClone(calls), [
    {
      sessionId: 'sess-2',
      provider: 'octava',
      model: 'deepseek-v4-flash-uncensored',
    },
  ])
})

test('applySessionModel skips empty sessionId or unset route', async () => {
  let invoked = false
  const directory = {
    select: async () => {
      invoked = true
      return { ok: true }
    },
  }

  assert.equal(
    await applySessionModel({
      directory,
      sessionId: '',
      route: { provider: 'octava', model: 'deepseek-v4-flash-uncensored', effort: '' },
      t,
    }),
    null,
  )
  assert.equal(
    await applySessionModel({
      directory,
      sessionId: 'sess-1',
      route: { provider: '', model: '', effort: '' },
      t,
    }),
    null,
  )
  assert.equal(invoked, false)
})

test('applySessionModel swallows subagent-tab restriction and surfaces remote errors', async () => {
  const subagentDir = {
    select: async () => {
      throw new Error('model selection is unavailable for addressed subagent sessions')
    },
  }
  assert.equal(
    await applySessionModel({
      directory: subagentDir,
      sessionId: 'child-1',
      route: { provider: 'sub2api', model: 'gemini-4-hydrogen', effort: 'low' },
      t,
    }),
    null,
  )

  const failDir = {
    select: async () => ({
      ok: false,
      error: { code: 'session/model-unavailable', message: 'not found' },
    }),
  }
  assert.equal(
    await applySessionModel({
      directory: failDir,
      sessionId: 'sess-1',
      route: { provider: 'sub2api', model: 'missing-model', effort: '' },
      t,
    }),
    'not found',
  )
})

test('useModelDirectory normalizes current selection and PATROL_COUNT.fallback is 8', () => {
  assert.equal(PATROL_COUNT.fallback, 8)
  const fakeDir = {
    store: {
      subscribe: () => () => {},
      getSnapshot: () => ({
        current: { provider: 'sub2api', model: 'gemini-4-hydrogen', reasoningEffort: 'low' },
        routable: true,
        groups: [{ id: 'sub2api', models: [{ id: 'gemini-4-hydrogen' }] }],
        status: 'ready',
        error: null,
      }),
    },
  }
  const state = useModelDirectory(fakeDir)
  assert.deepEqual(structuredClone(state.current), { provider: 'sub2api', model: 'gemini-4-hydrogen', effort: 'low' })
  assert.equal(state.routable, true)
  assert.equal(state.loading, false)
  assert.equal(state.error, null)
})
