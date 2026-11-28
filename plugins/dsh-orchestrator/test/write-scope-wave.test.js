import test from 'node:test'
import assert from 'node:assert/strict'
import { LIMITS } from '../lib/api.js'
import { WRITE_SCOPE_TOOL_CODES, WriteScopeError, createDelegateTool } from '../lib/delegate.js'
import { buildStagePrompt, createOrchestrateTool } from '../lib/orchestrate.js'
import { createWriteLeases } from '../lib/write-lease.js'
import { normalizeScope, parseWriteScope } from '../lib/write-scope.js'

const defineTool = (def) => def

function makeConfig() {
  return {
    enabled: { get: () => true },
    workerProvider: { get: () => 'sub2api' },
    workerModel: { get: () => 'gemini-4-hydrogen' },
    workerReasoningEffort: { get: () => 'low' },
  }
}

function makeExec(parentId = 'root-1') {
  return {
    cwd: '/tmp/test-repo',
    agent: { id: parentId, cwd: '/tmp/test-repo' },
    signal: { throwIfAborted() {}, aborted: false, addEventListener() {}, removeEventListener() {} },
  }
}

test('writeScope: [] parses and normalizes cleanly as read-only', () => {
  assert.deepEqual(parseWriteScope([]), { ok: true, entries: [], readOnly: true })
  const normalized = normalizeScope([], '/tmp/test-repo')
  assert.equal(normalized.ok, true)
  assert.equal(normalized.readOnly, true)
  assert.deepEqual(normalized.scope, [])
})

test('delegate supports concurrent read-only scouts without touching leases table', async () => {
  const leases = createWriteLeases()
  const calls = { start: [], rebind: 0, release: 0 }
  const wrappedLeases = {
    acquire: (opts) => leases.acquire(opts),
    rebind: (id, next) => {
      calls.rebind += 1
      return leases.rebind(id, next)
    },
    release: (id) => {
      calls.release += 1
      return leases.release(id)
    },
  }
  let seq = 0
  const tool = createDelegateTool({
    defineTool,
    config: makeConfig(),
    allowedTools: ['delegate', 'orchestrate', 'send_message', 'interrupt_agent', 'todo_write'],
    leases: wrappedLeases,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async (spec) => {
        seq += 1
        calls.start.push(spec)
        return { childId: `child-${seq}`, result: Promise.resolve({ stopReason: 'completed', output: [] }) }
      },
    },
  })

  // Writer holds src/
  const w1 = await tool.execute(
    { writeScope: ['src/'], description: 'writer one', prompt: 'edit src/' },
    makeExec(),
  )
  assert.equal(w1.subagentId, 'child-1')
  assert.equal(calls.rebind, 1)

  // Read-only scouts do NOT conflict with src/ or each other and skip leases.rebind/release
  const s1 = await tool.execute(
    { writeScope: [], description: 'scout one', prompt: 'inspect src/' },
    makeExec(),
  )
  const s2 = await tool.execute(
    { writeScope: [], description: 'scout two', prompt: 'inspect go.mod' },
    makeExec(),
  )
  assert.deepEqual(s1.writeScope, { leaseId: 'read-only', scope: [] })
  assert.deepEqual(s2.writeScope, { leaseId: 'read-only', scope: [] })
  assert.equal(calls.rebind, 1)
  assert.match(calls.start[1].prompt[0].text, /READ-ONLY SCOUT/)
  assert.deepEqual(tool.output.render({}, w1), [{ type: 'text', text: 'Started worker child-1 (writeScope: /tmp/test-repo/src)' }])
  assert.deepEqual(tool.output.render({}, s1), [{ type: 'text', text: 'Started worker child-2 (writeScope: [] read-only)' }])
})

test('delegate rejects write-scope overlap with actionable ERR_LEASE_CONFLICT guidance', async () => {
  const leases = createWriteLeases()
  const tool = createDelegateTool({
    defineTool,
    config: makeConfig(),
    allowedTools: ['delegate'],
    leases,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => ({ childId: 'writer-1' }),
    },
  })

  await tool.execute({ writeScope: ['pkg/auth/'], description: 'first writer', prompt: 'edit auth' }, makeExec())

  await assert.rejects(
    () =>
      tool.execute(
        { writeScope: ['pkg/'], description: 'overlapping writer', prompt: 'edit pkg' },
        makeExec(),
      ),
    (err) => {
      assert.ok(err instanceof WriteScopeError)
      assert.equal(err.code, WRITE_SCOPE_TOOL_CODES.conflict)
      assert.match(err.message, /ERR_LEASE_CONFLICT/)
      assert.match(err.message, /Barrier Wave/)
      return true
    },
  )
})

test('concurrency tracker enforces maxConcurrentWriters (4) and maxConcurrentWorkers (6) and cleans up failures', async () => {
  const leases = createWriteLeases()
  const activeWorkers = new Map()
  const maxWriters = 4
  const maxWorkers = 6

  const concurrency = {
    reserve({ slotId, parentId, readOnly }) {
      let workers = 0
      let writers = 0
      for (const entry of activeWorkers.values()) {
        if (entry.parentId !== parentId) continue
        workers += 1
        if (!entry.readOnly) writers += 1
      }
      if (!readOnly && writers >= maxWriters) {
        return { ok: false, message: `ERR_WAVE_POLICY: writers ${writers}/${maxWriters}` }
      }
      if (workers >= maxWorkers) {
        return { ok: false, message: `ERR_WAVE_POLICY: workers ${workers}/${maxWorkers}` }
      }
      activeWorkers.set(slotId, { parentId, readOnly })
      return { ok: true }
    },
    rebind(slotId, childId) {
      const entry = activeWorkers.get(slotId)
      if (!entry) return
      activeWorkers.delete(slotId)
      activeWorkers.set(childId, entry)
    },
    release(id) {
      activeWorkers.delete(id)
    },
  }

  let failNextStart = false
  let seq = 0
  const tool = createDelegateTool({
    defineTool,
    config: makeConfig(),
    allowedTools: ['delegate'],
    leases,
    concurrency,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        if (failNextStart) throw new Error('boom during spawn')
        seq += 1
        return { childId: `w-${seq}` }
      },
    },
  })

  // Start 4 writers cleanly
  for (let i = 1; i <= 4; i += 1) {
    await tool.execute(
      { writeScope: [`dir${i}/`], description: `writer ${i}`, prompt: `work ${i}` },
      makeExec(),
    )
  }
  // 5th writer must fail with ERR_WAVE_POLICY
  await assert.rejects(
    () => tool.execute({ writeScope: ['dir5/'], description: 'writer 5', prompt: 'work 5' }, makeExec()),
    (err) => err.code === WRITE_SCOPE_TOOL_CODES.limit && /ERR_WAVE_POLICY/.test(err.message),
  )

  // Read-only scouts fill slots 5 and 6, then 7th scout fails
  await tool.execute({ writeScope: [], description: 'scout 5', prompt: 'read 5' }, makeExec())
  await tool.execute({ writeScope: [], description: 'scout 6', prompt: 'read 6' }, makeExec())
  await assert.rejects(
    () => tool.execute({ writeScope: [], description: 'scout 7', prompt: 'read 7' }, makeExec()),
    /ERR_WAVE_POLICY/,
  )

  // Release 1 writer -> failed startActivation must not leak slot or lease
  leases.releaseByChild('w-1')
  concurrency.release('w-1')
  failNextStart = true
  await assert.rejects(
    () => tool.execute({ writeScope: ['dir1/'], description: 'failing writer', prompt: 'fail' }, makeExec()),
    /boom during spawn/,
  )
  failNextStart = false
  // dir1/ and slot must now still be free!
  const recovered = await tool.execute(
    { writeScope: ['dir1/'], description: 'retry dir1', prompt: 'retry' },
    makeExec(),
  )
  assert.match(recovered.subagentId, /^w-/)
})

test('orchestrate uses maxConcurrency bounds 1..5 (default 4) and allows writeScope: []', async () => {
  assert.deepEqual(LIMITS.maxConcurrency, { min: 1, max: 5, default: 4 })

  const prompt = buildStagePrompt({
    stage: { name: 'inspect', prompt: 'Inspect files' },
    stageIndex: 0,
    stageCount: 1,
    item: { path: 'a.go' },
    itemIndex: 0,
    itemCount: 1,
    writeScope: [],
  })
  assert.match(prompt, /READ-ONLY SCOUT/)
  assert.match(prompt, /LEAF NODE/)

  const leases = createWriteLeases()
  let started = 0
  const tool = createOrchestrateTool({
    defineTool,
    config: makeConfig(),
    leases,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        started += 1
        return {
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
          dispose: async () => {},
        }
      },
    },
  })

  const res = await tool.execute(
    {
      writeScope: [],
      description: 'Scan test items',
      items: [{ id: 1 }, { id: 2 }],
      stages: [{ name: 'scan', prompt: 'Scan item' }],
      maxConcurrency: 4,
    },
    makeExec(),
  )
  assert.equal(res.agentsStarted, 2)
  assert.equal(res.errors.length, 0)
  assert.equal(started, 2)
  const rendered = tool.output.render({}, res)
  assert.equal(rendered.length, 1)
  const [summaryLine, ...jsonLines] = rendered[0].text.split('\n')
  assert.equal(summaryLine, 'orchestration finished: 2/2 items, 0 errors, 2 workers started')
  assert.deepEqual(JSON.parse(jsonLines.join('\n')), { results: res.results, errors: res.errors })
  await assert.rejects(
    () =>
      tool.execute(
        {
          writeScope: [],
          items: [{ id: 1 }],
          stages: [{ name: 'scan', prompt: 'Scan item' }],
          maxConcurrency: 6,
        },
        makeExec(),
      ),
    /maxConcurrency/,
  )
})
