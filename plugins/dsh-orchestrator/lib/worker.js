/**
 * Shared worker plumbing for `delegate` and `orchestrate`, including the runtime
 * environment manifest and deterministic leaf-node execution guardrails injected
 * into isolated worker prompts.
 */

import { execFileSync } from 'node:child_process'

let cachedEnv

/** Probe local runtime versions once cleanly for injection into worker manifests. */
export function detectRuntimeEnvironment() {
  if (cachedEnv !== undefined) return cachedEnv
  let python = 'python3 (version unknown)'
  let go = 'go (not installed or unavailable)'
  try {
    const out = execFileSync('python3', ['--version'], {
      timeout: 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (out) python = out.replace(/^Python\s+/i, '')
  } catch {
    // Keep fallback if python3 is unavailable in test/restricted environments.
  }
  try {
    const out = execFileSync('go', ['version'], {
      timeout: 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (out) {
      const match = /go version\s+(\S+)/i.exec(out)
      go = match ? match[1] : out
    }
  } catch {
    // Keep fallback if go is not installed.
  }
  cachedEnv = Object.freeze({
    os: 'Headless Linux (non-interactive; no TTY; no root/sudo)',
    python,
    go,
    node: process.version,
  })
  return cachedEnv
}

/**
 * Read the dispatch-mode switch (`config.enabled`) whether it is a volatile ref or
 * a plain value. Absent or unreadable fields default to `true` so partial configs keep
 * dispatch mode active unless explicitly turned off.
 */
export function isDispatchEnabled(config) {
  try {
    const field = config?.enabled
    const value = typeof field?.get === 'function' ? field.get() : field
    return value !== false
  } catch {
    return true
  }
}

/** The worker route from config, in the `AgentOptions` shape `startActivation` takes. */
export function readRoute(config) {
  const provider = String(config.workerProvider.get() ?? '').trim()
  const model = String(config.workerModel.get() ?? '').trim()
  if (provider === '' || model === '') {
    throw new Error('orchestrator: the worker route is not configured (set workerProvider and workerModel)')
  }
  const effort = String(config.workerReasoningEffort.get() ?? '').trim()
  // Changing the route without naming an effort lets the model resolve its own default,
  // so an empty effort is simply left out rather than sent as an empty string.
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
}

/** One optional string parameter, trimmed; a wrong type fails loudly. */
function stringArg(args, key, tool) {
  const value = args?.[key]
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error(`${tool}: "${key}" must be a string when provided`)
  return value.trim()
}

/**
 * A per-call route override, named like the native `subagent` tool's parameters.
 *
 * It exists for one case only: the user explicitly names a model for a specific
 * delegation. Provider and model belong together, so a half-specified override is
 * refused instead of silently falling back to the configured route. An omitted
 * effort leaves the route's own effort out, so the selected model resolves its
 * own default.
 */
export function readRouteOverride(args, tool) {
  const provider = stringArg(args, 'provider', tool)
  const model = stringArg(args, 'model', tool)
  const effort = stringArg(args, 'reasoning_effort', tool)
  if (provider === '' && model === '' && effort === '') return undefined
  if (provider === '' || model === '') {
    throw new Error(`${tool}: "provider" and "model" must be given together to override the worker route`)
  }
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
}

function sanitizeWorkerTag(workerTag) {
  const clean = String(workerTag ?? 'worker')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return clean || 'worker'
}

/**
 * Build the structured contract + runtime manifest prefix prepended to isolated
 * worker prompts. Deterministic replacements accompany every restriction.
 */
export function buildWorkerPrefix({
  writeScope = [],
  readOnly = false,
  workerTag = 'worker',
  env = detectRuntimeEnvironment(),
} = {}) {
  const tag = sanitizeWorkerTag(workerTag)
  const isReadOnly = readOnly === true || !Array.isArray(writeScope) || writeScope.length === 0
  const scopeDisplay = isReadOnly ? '[] (READ-ONLY SCOUT)' : writeScope.join(', ')
  const scopeRule = isReadOnly
    ? '- Write Permission: READ-ONLY SCOUT (`writeScope: []`). Do NOT create, edit, or delete ANY file. Inspect/search/read and return findings only.'
    : `- **Assigned Write Scope**: \`${scopeDisplay}\`\n- Create, edit, or delete files STRICTLY inside your assigned \`writeScope\`. Do NOT touch out-of-scope files (e.g., \`go.mod\`, \`package.json\`, \`Makefile\`); list any required out-of-scope manifest edits under \`DEFERRED_SHARED_CHANGES\` in your final report.`

  return [
    '# WORKER EXECUTION CONTRACT (LEAF NODE)',
    'You are an isolated, terminal execution worker (`maxDepth: 1`).',
    '- You CANNOT spawn or delegate to subagents. Complete the entire assigned scope yourself.',
    '- Reply in the same language as the task instructions below with concise technical precision.',
    '- NEVER emit `<thinking>`, `</thinking>`, `<think>`, or `</think>` XML tags in your output. End your turn directly with your final report; NEVER call `send_message` to report completion (the parent receives your closing message automatically).',
    scopeRule,
    '',
    '# RUNTIME ENVIRONMENT MANIFEST',
    `- OS: ${env.os}`,
    `- Python: ${env.python} (PEP 594 enforced: \`crypt\`, \`cgi\`, \`cgitb\`, \`imghdr\`, \`telnetlib\`, \`distutils\`, \`pipes\`, \`uu\` ARE REMOVED — use \`hashlib.scrypt\`, \`hashlib.pbkdf2_hmac\`, \`hmac\`, \`secrets\`, or installed packages instead)`,
    `- Go: ${env.go}`,
    `- Node: ${env.node}`,
    `- Worker Tag: ${tag}`,
    '',
    '# MANDATORY EXECUTION GUARDRAILS',
    `1. **No Nested Shell Quoting**: NEVER run \`bash -c "python3 -c '...'"\` or multi-line inline scripts with nested quotes. Write scripts to \`/tmp/w_${tag}_task.py\` (or \`.sh\`) via file-write tool or \`cat <<'EOF' > /tmp/w_${tag}_task.py\`, execute it, and delete the temp file when done.`,
    '2. **Ephemeral Networking Only**: Parallel workers share localhost. NEVER bind hardcoded ports (`3000`, `5000`, `8000`, `8080`, etc.). Always bind `127.0.0.1:0` (Go `httptest.NewServer` or `net.Listen("tcp", "127.0.0.1:0")`; Python `HTTPServer(("127.0.0.1", 0), ...)`) and read the assigned port; always terminate background servers on exit (`defer srv.Close()` or `trap \'kill $PID 2>/dev/null\' EXIT`).',
    '3. **Non-Interactive & Repo-Safe Shell**: NEVER run `sudo`, `su`, `passwd`, or interactive prompts. Pass non-interactive flags (`GIT_TERMINAL_PROMPT=0`, `--yes`, `--batch`). Wrap builds/tests with `timeout 180s <cmd>`. Check `git rev-parse --is-inside-work-tree >/dev/null 2>&1` before git commands, run `mkdir -p` before `cd`, and keep `glob`/`grep` scoped inside the workspace.',
    '',
    '# REQUIRED FINAL REPORT FORMAT',
    '- **STATUS**: `SUCCESS` | `PARTIAL` | `BLOCKED`',
    '- **FILES_MODIFIED**: paths touched (or `None (read-only)`)',
    '- **VERIFICATION**: exact commands run + pass/fail outcome',
    '- **DEFERRED_SHARED_CHANGES**: edits needed in out-of-scope shared files, or `None`',
    '',
    '---',
    '',
  ].join('\n')
}

/**
 * Compatibility wrapper preserving the exported `languageNote` signature for callers
 * that do not pass explicit scope metadata.
 */
export function languageNote(_prompt) {
  return buildWorkerPrefix({ readOnly: false })
}

/**
 * The spec handed to `ctx.subagents.startActivation`.
 */
export function buildSpawnActivation({
  cwd,
  prompt,
  label,
  parent,
  route,
  maxDepth,
  signal,
  outputSchema,
  delivery,
}) {
  return {
    provider: 'spawn',
    label,
    ...(cwd === undefined ? {} : { cwd }),
    prompt: [{ type: 'text', text: prompt }],
    parent,
    agentOptions: route,
    ...(maxDepth === undefined ? {} : { maxDepth }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    signal,
    delivery,
  }
}
