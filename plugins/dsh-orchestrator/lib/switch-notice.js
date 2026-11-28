/**
 * Deferred dispatch-switch notices.
 *
 * The panel writes `enabled` as volatile config, and the loader announces the change on
 * `loader/volatile-update`. The plugin could push a notice the moment the switch flips,
 * but that would splice a message into a turn the user is still reading — the same reason
 * supervision uses `followup` instead of `steer`.
 *
 * This module records the change and holds it until the next user turn begins. The notice
 * then rides along with that turn, so the main agent learns the new state at the exact
 * moment it starts planning again, and the conversation gains no extra bubble.
 *
 * One record per agent: a user who flips the switch three times before typing gets one
 * notice describing the final state, not three describing the path it took.
 */

/** The durable `source.kind` a switch notice carries, so it is distinguishable in the log. */
export const SWITCH_SOURCE_KIND = 'orchestrator-switch'

/**
 * The notice text for one switch state.
 *
 * It names the tools that changed hands, because that is what the main agent has to act
 * on: with dispatch on it must delegate, with dispatch off it must work directly. The
 * wording deliberately avoids "you may" — the gate is not advisory.
 */
export function switchNoticeText(enabled) {
  if (enabled) {
    return (
      '[ORCHESTRATOR STATUS CHANGED] Dispatch mode is now ENABLED (this supersedes any earlier disabled notice in conversation history). ' +
      'You operate strictly in the control plane: route ALL file inspection/search/read via `delegate(writeScope=[])` ' +
      'and ALL edits/builds/tests via `delegate(writeScope=[minimal_paths])` or `orchestrate`. ' +
      'Direct local tools (`bash`, `read`, `write`, `edit`, `glob`, `grep`) are HARD-BLOCKED even if listed by an upstream proxy.'
    )
  }
  return (
    '[ORCHESTRATOR STATUS CHANGED] Dispatch mode is now DISABLED (this supersedes any earlier enabled notice in conversation history). ' +
    'Use regular tools (`read`, `write`, `edit`, `bash`, `glob`, `grep`) directly; `delegate` and `orchestrate` are blocked.'
  )
}

function switchTextContent(data) {
  const raw = data?.content ?? data?.message?.content
  if (typeof raw === 'string') return raw
  if (!Array.isArray(raw)) return ''
  let text = ''
  for (const part of raw) {
    if (part !== null && typeof part === 'object' && typeof part.text === 'string') text += part.text
  }
  return text
}

/**
 * Inspect session log events backwards to infer the most recent dispatch state seen by the
 * root agent before a cold resume, preventing stale "disabled" notices in prior history from
 * overriding live enabled state. Returns `boolean`, or `undefined` when unknown.
 */
export function detectHistoricalDispatchState(events) {
  if (!Array.isArray(events) || events.length === 0) return undefined

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'user/message') continue
    const source = ev?.data?.source
    if (source?.kind !== SWITCH_SOURCE_KIND) continue
    if (typeof source.enabled === 'boolean') return source.enabled
    const text = switchTextContent(ev.data)
    if (/「关闭」|now DISABLED|switched to OFF/i.test(text)) return false
    if (/「开启」|now ENABLED|switched to ON/i.test(text)) return true
  }

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'request/header') continue
    const tools = ev?.data?.header?.tools
    if (!Array.isArray(tools)) continue
    const names = new Set()
    for (const tool of tools) {
      if (typeof tool?.name === 'string' && tool.name !== '') names.add(tool.name)
    }
    if (names.has('delegate') && !names.has('bash')) return true
    if (names.has('bash') && !names.has('delegate')) return false
  }

  return undefined
}

/**
 * Track the switch state per agent and hand back one notice per pending change.
 *
 * `readEnabled()` is the live switch reader (`isDispatchEnabled(config)`), called on every
 * check so the record always compares against the value the gate will enforce.
 *
 * The first observation of an agent is a baseline, not a change: an agent created while
 * dispatch is off must not receive a "switched to off" notice for a switch nobody flipped.
 */
export function createSwitchNotices({ readEnabled, logger } = {}) {
  /**
   * agentId -> the switch state the agent last knew.
   *
   * This is the baseline a pending notice is measured against, not a record of the previous
   * observation. Keeping it that way is what makes a round trip (on -> off -> on) leave no
   * trace: the agent is back where it started, so there is nothing to announce.
   */
  const baseline = new Map()
  /** agentId -> the state a pending notice should describe. */
  const pending = new Map()

  const warn = (message) => {
    try {
      logger?.warn?.(message)
    } catch {
      // A logger must never break a turn.
    }
  }

  /**
   * Record the current switch state for one agent.
   *
   * Called from `loader/volatile-update` (the panel wrote the switch) and from
   * `agent/created` (a new agent needs a baseline). A change is only recorded when the
   * agent already had a baseline, so a fresh agent never inherits a phantom notice.
   */
  const observe = (agentId, { historicalEnabled } = {}) => {
    if (typeof agentId !== 'string' || agentId === '') return
    let current
    try {
      current = readEnabled() === true
    } catch (error) {
      warn(`orchestrator: switch notice: cannot read the switch: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!baseline.has(agentId)) {
      if (typeof historicalEnabled === 'boolean') {
        baseline.set(agentId, historicalEnabled)
        if (historicalEnabled !== current) pending.set(agentId, current)
      } else {
        baseline.set(agentId, current)
      }
      return
    }
    if (baseline.get(agentId) === current) {
      // Back to the state the agent already knows: drop any pending notice.
      pending.delete(agentId)
      return
    }
    pending.set(agentId, current)
  }

  /**
   * Take the pending notice for one agent, if any.
   *
   * Returns `undefined` when nothing changed. The record is consumed on read: the notice
   * describes a transition, and repeating it on every later turn would be noise.
   */
  const take = (agentId) => {
    if (typeof agentId !== 'string' || agentId === '') return undefined
    if (!pending.has(agentId)) return undefined
    const enabled = pending.get(agentId)
    pending.delete(agentId)
    // The agent is about to be told, so this becomes the state it knows: a later flip back
    // is measured against it, and the same notice is never produced twice.
    baseline.set(agentId, enabled)
    return { enabled, text: switchNoticeText(enabled) }
  }

  /** Drop every record for an agent that went away. */
  const forget = (agentId) => {
    baseline.delete(agentId)
    pending.delete(agentId)
  }

  /** Test seam: whether a notice is waiting for this agent. */
  const hasPending = (agentId) => pending.has(agentId)

  return { observe, take, forget, hasPending }
}
