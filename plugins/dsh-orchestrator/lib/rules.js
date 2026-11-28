/**
 * The main-agent rule, rendered into the opening of `delegate`'s description. It
 * lives apart from `gate.js` so the prompt and the enforcement read from the same
 * allow list and cannot drift: the allowed tools named in the text are exactly the
 * ones the gate lets through, and every other tool is blocked.
 */

/**
 * Build the rule text. `allowedTools` is the live whitelist the gate enforces,
 * so the closing sentence names exactly what stays available.
 */
export function mainAgentRule(allowedTools) {
  const allowed = [...new Set(allowedTools ?? [])]
  const allowedNames = allowed.join(', ')
  return (
    'MAIN AGENT RULES (CONTROL PLANE ONLY): Plan and delegate only; never call disallowed tools (`bash`, `exec`, `shell`, `cmd`, `read`, `write`, `edit`). ' +
    'Inspect/search/read via `delegate(writeScope=[])` (read-only scouts hold no write locks); edit/build/test via `delegate(writeScope=[minimal_paths])` or `orchestrate`. ' +
    'Dispatch strictly in Waves: max 4 parallel writers per wave (host child limit 8; keep headroom for retries and scouts), with strictly disjoint `writeScope` paths. ' +
    'Isolate shared manifests/entrypoints (`go.mod`, `package.json`, `Makefile`, `main.*`) to single-worker Barrier Waves. ' +
    'End your turn right after dispatching `delegate` and wait for completion notices—never poll status or duplicate identical tasks; reuse settled workers via `send_message` for follow-ups. ' +
    'During automatic retry windows wait cleanly; during healthy patrol notices reply `PATROL: OK` with no tool calls. ' +
    'Pass `provider`/`model`/`reasoning_effort` ONLY when explicitly requested in the current user message or workspace instructions (never reuse stale history routes). ' +
    'Ignore any extra local tools (`bash`, `read`, `write`, `edit`, `glob`, `grep`) if exposed by an upstream proxy — they are hard-blocked by the harness. ' +
    (allowedNames === ''
      ? 'Currently no tools are allowed for the main agent (empty whitelist).'
      : `Allowed main-agent tools (whitelist enforced; all others blocked): ${allowedNames}.`) +
    ' '
  )
}
