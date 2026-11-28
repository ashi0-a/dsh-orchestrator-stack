import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SUPERVISION_NORMAL_DENIAL,
  SUPERVISION_TODO_DENIAL,
  allowGuard,
  hiddenTools,
} from '../lib/gate.js'
import { installToolSurface, filterPromptSections } from '../lib/tool-surface.js'
import { buildWorkerPrefix } from '../lib/worker.js'

test('buildWorkerPrefix injects leaf contract, PEP 594, ephemeral ports, no-thinking rule, and shared deferral', () => {
  const writerPrompt = buildWorkerPrefix({
    writeScope: ['internal/auth/'],
    readOnly: false,
    workerTag: 'auth_1',
    env: { os: 'Linux', python: '3.14.10', go: 'go1.27.4', node: 'v26.13.1' },
  })
  assert.match(writerPrompt, /LEAF NODE/)
  assert.match(writerPrompt, /PEP 594/)
  assert.match(writerPrompt, /127\.0\.0\.1:0/)
  assert.match(writerPrompt, /\/tmp\/w_auth_1_task\.py/)
  assert.match(writerPrompt, /<thinking>/)
  assert.match(writerPrompt, /DEFERRED_SHARED_CHANGES/)
  assert.match(writerPrompt, /internal\/auth\//)

  const scoutPrompt = buildWorkerPrefix({
    writeScope: [],
    readOnly: true,
    workerTag: 'scout_1',
    env: { os: 'Linux', python: '3.14.10', go: 'go1.27.4', node: 'v26.13.1' },
  })
  assert.match(scoutPrompt, /READ-ONLY SCOUT/)
})

test('installToolSurface hides delegation tools from child workers and restricts main agent to whitelist', () => {
  const allDefs = [
    { name: 'delegate' },
    { name: 'orchestrate' },
    { name: 'subagent' },
    { name: 'subagent_fork' },
    { name: 'bash' },
    { name: 'read' },
    { name: 'send_message' },
  ]
  const fakeTools = {
    definitions: () => allDefs,
  }

  const dispose = installToolSurface({
    tools: fakeTools,
    allowed: ['delegate', 'orchestrate', 'send_message'],
    enabled: () => true,
  })
  try {
    const mainDefs = fakeTools.definitions({ options: { subagentDepth: 0 } }).map((d) => d.name)
    assert.deepEqual(mainDefs, ['delegate', 'orchestrate', 'send_message'])

    const workerDefs = fakeTools.definitions({ options: { subagentDepth: 1 } }).map((d) => d.name)
    assert.deepEqual(workerDefs, ['bash', 'read', 'send_message'])
    assert.deepEqual(hiddenTools(['bash', 'delegate'], ['delegate']), ['bash'])
  } finally {
    dispose()
  }
})

test('gate.js redirects disallowed main-agent tools to delegate(writeScope=...) and names PATROL: OK', () => {
  const guard = allowGuard(['delegate', 'orchestrate', 'send_message'])
  const refusal = guard({ name: 'bash', arguments: { command: 'ls' } })
  assert.match(refusal, /delegate\(writeScope=\[\]\)/)
  assert.match(refusal, /delegate\(writeScope=\[minimal_paths\]\)/)
  assert.match(SUPERVISION_TODO_DENIAL, /PATROL: OK/)
  assert.match(SUPERVISION_NORMAL_DENIAL, /PATROL: OK/)
})

test('filterPromptSections strips hidden tool sections per role and preserves core/allowed sections', () => {
  const sections = [
    { name: 'persona:prefix', text: 'Orchestrator' },
    { name: 'context:file-reference', text: '@file' },
    { name: 'tool:delegate', text: 'Use delegate' },
    { name: 'tool:bash', text: 'Use bash' },
    { name: 'tool:read', text: 'Use read' },
    { name: 'tool:glob', text: 'Use glob' },
    { name: 'tool:grep', text: 'Use grep' },
    { name: 'tool:jobs', text: 'Track background jobs' },
    { name: 'tool:subagent', text: 'Start independent delegations with subagent' },
    { name: 'team:policy', text: 'Team policy' },
    { name: 'mcp:github', text: 'GitHub MCP' },
  ]

  const mainFiltered = filterPromptSections({
    sections,
    agent: { options: { subagentDepth: 0 } },
    allowed: ['delegate', 'orchestrate', 'send_message'],
    enabled: true,
  })
  assert.deepEqual(
    mainFiltered.map((s) => s.name),
    ['persona:prefix', 'context:file-reference', 'tool:delegate'],
  )

  const workerFiltered = filterPromptSections({
    sections,
    agent: { options: { subagentDepth: 1 } },
    allowed: ['delegate', 'orchestrate'],
    enabled: true,
  })
  assert.deepEqual(
    workerFiltered.map((s) => s.name),
    [
      'persona:prefix',
      'context:file-reference',
      'tool:bash',
      'tool:read',
      'tool:glob',
      'tool:grep',
      'tool:jobs',
      'team:policy',
      'mcp:github',
    ],
  )

  const disabledFiltered = filterPromptSections({
    sections,
    agent: { options: { subagentDepth: 0 } },
    allowed: ['delegate'],
    enabled: false,
  })
  assert.equal(disabledFiltered.some((s) => s.name === 'tool:bash'), true)
  assert.equal(disabledFiltered.some((s) => s.name === 'tool:delegate'), false)
})
