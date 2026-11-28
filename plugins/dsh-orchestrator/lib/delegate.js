/**
 * Delegation tool. Dependency-free: `defineTool` is passed in, so the request
 * building can be tested without the DSH runtime.
 *
 * Why this exists (see docs/adr/0001): the native `subagent` tool's `agentOptions`
 * are plain config with no volatile field, so a settings write cannot change the
 * default worker route. This tool reads the route from the plugin's own volatile
 * config on every call, so a change applies from the next delegation.
 *
 * Route reading and request shaping live in `worker.js`, shared with `orchestrate`.
 * A delegated child does not inherit this tool any more (`lib/index.js` restricts
 * it away), so the description and the parameters can assume a main-agent reader:
 * there is only one text, and it is written for the planner.
 */

import { DELEGATE_TOOL, DELIVERY, disabledToolMessage } from './api.js'
import { mainAgentRule } from './rules.js'
import {
  buildSpawnActivation,
  buildWorkerPrefix,
  isDispatchEnabled,
  languageNote,
  readRoute,
  readRouteOverride,
} from './worker.js'
import {
  WriteScopeError,
  WRITE_SCOPE_TOOL_CODES,
  claimWriteScope,
  releaseWriteScope,
  requireWriteScope,
} from './write-scope-tool.js'

export { DELEGATE_TOOL, buildWorkerPrefix, languageNote, readRoute, readRouteOverride }

/**
 * The tool-level write-scope seam is shared with `orchestrate`, so both tools refuse with
 * the same `write-scope-*` codes and the same `details` rows. It is re-exported here
 * because `delegate` was the first tool to declare it and callers import it from the tool
 * they use.
 */
export { WriteScopeError, WRITE_SCOPE_TOOL_CODES } from './write-scope-tool.js'

/** The delegate spec: the prompt carries the structured worker contract and delivery answers the parent. */
export function buildActivation({
  args,
  parent,
  route,
  maxDepth,
  signal,
  writeScope,
  readOnly,
  workerTag,
}) {
  const scope = Array.isArray(writeScope)
    ? writeScope
    : Array.isArray(args?.writeScope)
      ? args.writeScope
      : []
  const explicitScopeProvided = Array.isArray(writeScope) || Array.isArray(args?.writeScope)
  const isReadOnly =
    typeof readOnly === 'boolean' ? readOnly : explicitScopeProvided ? scope.length === 0 : false
  const tag = workerTag ?? args?.description ?? 'delegate'
  return buildSpawnActivation({
    cwd: args.cwd,
    prompt: buildWorkerPrefix({ writeScope: scope, readOnly: isReadOnly, workerTag: tag }) + args.prompt,
    label: args.description,
    parent,
    route,
    maxDepth,
    signal,
    delivery: DELIVERY.delegate,
  })
}

export function createDelegateTool({
  defineTool,
  subagents,
  config,
  onStarted,
  allowedTools,
  deniedTools,
  leases,
  checkConcurrency,
  concurrency,
}) {
  // `allowedTools` is the Allowed Tools whitelist the gate enforces: a function when the
  // host owns the list, read again whenever the description is rendered, so a settings
  // change reaches the prompt without re-registering the tool. A fixed array is still
  // accepted, for tests and callers that have no live config. `deniedTools` is accepted
  // only as a legacy alias, so an older caller cannot silently describe the wrong rule.
  const list = allowedTools ?? deniedTools
  const liveAllowed = typeof list === 'function' ? list : () => list
  const enabled = () => isDispatchEnabled(config)
  const rule = () => mainAgentRule(liveAllowed())
  const body =
    'Delegate a self-contained task to an isolated subagent worker (cannot see this conversation). ' +
    'Prompt must state the goal, exact allowed files or read-only role, verification commands, and fallback plan; writeScope is required ([] for read-only scouts; minimal disjoint paths for writers). ' +
    'Returns the subagent id immediately and auto-notifies on completion; NEVER ask workers to call send_message to report back. ' +
    'Use send_message to steer active workers or reuse settled workers for fixes/follow-ups instead of spawning duplicates. ' +
    'Dispatch one Wave at a time (max 4 parallel writers per wave); use orchestrate for homogeneous batches.'
  const descriptionOf = () => (enabled() ? rule() + body : body)

  // A provisional id lets the lease and concurrency slot be registered before the host names
  // the child: a conflict is refused before `startActivation`. `rebind` moves both to the real
  // child id once the host creates it.
  let pending = 0
  const nextPendingChildId = (parent) => {
    pending += 1
    return `pending:${String(parent?.id ?? 'parent')}:${String(pending)}`
  }

  /** Normalize and claim the declared scope. A missing declaration is refused here. */
  const acquireLease = (args, exec, parent, childId) =>
    claimWriteScope({
      args,
      exec,
      parent,
      leases,
      childId,
      tool: 'delegate',
    })

  const tool = defineTool({
    name: DELEGATE_TOOL,
    description: descriptionOf(),
    parameters: {
      cwd: {
        type: 'string',
        description: 'Initial working directory (relative paths resolve against current cwd; omit to inherit).',
      },
      writeScope: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        // Required: `[]` designates a read-only scout (no write lease acquired); non-empty
        // declarations are checked against active leases before dispatch.
        description:
          'Required list of writable file/directory paths, or [] for a read-only scout (no write lock). ' +
          'Checked against active write leases before dispatch; overlaps fail with write-scope-conflict. ' +
          'Relative paths resolve against cwd; directories use trailing "/" or "/**"; never pass "*".',
      },
      description: {
        type: 'string',
        required: true,
        description: 'Short 3-5 word task summary shown in UI and wave plans.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'Complete self-contained instructions for the worker (it cannot see this conversation).',
      },
      provider: {
        type: 'string',
        description:
          'Optional route override: pass with "model" ONLY when explicitly named in the current user request or workspace instructions; omit for default worker route.',
      },
      model: {
        type: 'string',
        description:
          'Optional route override: pass with "provider" ONLY when explicitly named in the current user request or workspace instructions; omit for default worker route.',
      },
      reasoning_effort: {
        type: 'string',
        description: 'Optional reasoning effort override: set only when explicitly requested alongside provider/model.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          subagentId: { type: 'string' },
          writeScope: {
            type: 'object',
            additionalProperties: false,
            properties: {
              leaseId: { type: 'string' },
              scope: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `Started worker ${value.subagentId} (writeScope: ${value.writeScope?.scope?.length ? value.writeScope.scope.join(', ') : '[] read-only'})`,
        },
      ],
    },
    // Workers are independent by contract, so several in one wave may be started in one message.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!enabled()) throw new Error(disabledToolMessage(DELEGATE_TOOL))
      const parent = exec.agent
      if (!parent) throw new Error('delegate requires a calling agent (exec.agent was undefined)')
      // Requiredness is declared in the schema, but direct tool use still needs the
      // contract checked: no route is read and no worker starts without a declaration.
      requireWriteScope(args, DELEGATE_TOOL)
      if (typeof args?.prompt !== 'string' || args.prompt.trim() === '') throw new Error('delegate requires a non-empty prompt')
      if (typeof args?.description !== 'string' || args.description.trim() === '') throw new Error('delegate requires a non-empty description')
      // An explicit per-call override wins and is never read from config; otherwise the
      // route is read at call time, so a changed route applies from this delegation on.
      const route = readRouteOverride(args, DELEGATE_TOOL) ?? readRoute(config)
      exec.signal.throwIfAborted()
      const pendingId = nextPendingChildId(parent)
      // The lease is claimed before concurrency & activation: conflicts fail before spawn.
      const held = acquireLease(args, exec, parent, pendingId)
      const isReadOnly = held.readOnly === true
      let handedOff = false
      let slotReserved = false
      try {
        if (typeof checkConcurrency === 'function') {
          const checked = checkConcurrency({
            parent,
            readOnly: isReadOnly,
            scope: held.scope,
            config,
          })
          if (checked === false || (checked && typeof checked === 'object' && checked.ok === false)) {
            const msg =
              (checked && typeof checked === 'object' && typeof checked.message === 'string' && checked.message) ||
              'ERR_WAVE_POLICY: concurrent worker limit exceeded. Wait for active workers to settle before dispatching the next wave.'
            throw new WriteScopeError(WRITE_SCOPE_TOOL_CODES.limit, msg)
          }
        }
        if (concurrency && typeof concurrency.reserve === 'function') {
          const reserved = concurrency.reserve({
            slotId: pendingId,
            parentId: typeof parent?.id === 'string' ? parent.id : '',
            readOnly: isReadOnly,
          })
          if (reserved === false || (reserved && typeof reserved === 'object' && reserved.ok === false)) {
            const msg =
              (reserved && typeof reserved === 'object' && typeof reserved.message === 'string' && reserved.message) ||
              'ERR_WAVE_POLICY: concurrent worker limit exceeded. Wait for active workers to settle before dispatching the next wave.'
            throw new WriteScopeError(WRITE_SCOPE_TOOL_CODES.limit, msg)
          }
          slotReserved = true
        }
        const spec = buildActivation({
          args,
          parent,
          route,
          maxDepth: subagents.resolveMaxDepth(undefined),
          signal: exec.signal,
          writeScope: held.scope,
          readOnly: isReadOnly,
          workerTag: pendingId,
        })
        const started = await subagents.startActivation(spec)
        const childId = started?.childId
        if (typeof childId !== 'string' || childId === '') {
          throw new Error('delegate: startActivation returned no child id')
        }
        let scope = held.scope
        // `rebind` is what keeps a writer lease attached to the real child; read-only scouts
        // hold `'read-only'` without registering in `leases`.
        if (!isReadOnly && typeof leases?.rebind === 'function') {
          const rebound = leases.rebind(held.leaseId, { childId })
          if (!rebound.ok) {
            throw new WriteScopeError(WRITE_SCOPE_TOOL_CODES.invalid, rebound.message)
          }
          if (Array.isArray(rebound.lease?.scope)) scope = rebound.lease.scope
        }
        if (slotReserved && concurrency && typeof concurrency.rebind === 'function') {
          concurrency.rebind(pendingId, childId)
        }
        // From here on the child owns the lease & slot: `subagent/end` and `agent/disposed` release them.
        handedOff = true
        // Supervision is best-effort: a missing or broken callback must neither fail the
        // dispatch nor change what the main agent receives back.
        try {
          const notified = typeof onStarted === 'function' ? onStarted(parent, started, args) : undefined
          // The callback is synchronous, but tolerate an async one without awaiting it.
          if (notified !== undefined && typeof notified.catch === 'function') notified.catch(() => {})
        } catch {
          // Deliberately swallowed: a supervision bug cannot be allowed to affect dispatch.
        }
        return {
          kind: 'activation',
          subagentId: childId,
          writeScope: { leaseId: held.leaseId, scope: [...scope] },
        }
      } finally {
        // A dispatch that never handed the child off must not leak its lease or concurrency slot.
        if (!handedOff) {
          if (!isReadOnly) releaseWriteScope(leases, held)
          if (slotReserved && concurrency && typeof concurrency.release === 'function') {
            concurrency.release(pendingId)
          }
        }
      }
    },
  })
  // The host reads `description` while it builds a request (its own run_code tool uses a
  // getter for the same reason), so this keeps the rule text in step with the gate.
  Object.defineProperty(tool, 'description', {
    enumerable: true,
    configurable: true,
    get: descriptionOf,
  })
  return tool
}
