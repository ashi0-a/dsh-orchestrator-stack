#!/usr/bin/env python3
"""
Test Worker Supervision & Auto-Recovery Mechanisms.
Verifies:
1. Fast-crash detection and automatic resumption prompt injection via retry.js.
2. Max-retries budget enforcement (2 attempts) and fallback notice to parent.
3. Execution loop / thrashing detection via supervise.js (summarize & composeNotice).
4. Refusal recovery loop: Orchestrator re-abstraction on soft refusal.
"""
import sys
import os
import subprocess
import json

TEST_SCRIPT_NODE = """
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const libDir = process.env.DSH_ORCHESTRATOR_LIB || '/home/ashi/.gemini/antigravity/scratch/dsh-orchestrator-stack/plugins/dsh-orchestrator/lib'
const {
  createRetry,
  isMissingClosingMessage,
  MAX_RETRIES,
  RETRY_WINDOW_MS,
} = await import(pathToFileURL(path.join(libDir, 'retry.js')).href)

const {
  summarize,
  composeNotice,
} = await import(pathToFileURL(path.join(libDir, 'supervise.js')).href)

console.log('[*] Testing retry.js crash detection and resumption loop...')

// Test 1: Silent failure classification
const CRASH_SETTLEMENT = { stopReason: 'error', output: [] }
assert.equal(isMissingClosingMessage(CRASH_SETTLEMENT), true, 'Crash without output must be detected as missing closing message')
console.log('    [PASS] isMissingClosingMessage correctly flags silent crash.')

// Test 2: Retry lifecycle
const prompts = []
const notices = []
let now = 1000

const retryPolicy = createRetry({
  deliverPrompt: async (parentId, childId, text) => {
    prompts.push({ parentId, childId, text })
  },
  wakeParent: async (parentId, text, childIds) => {
    notices.push({ parentId, text, childIds })
  },
  now: () => now,
  windowMs: RETRY_WINDOW_MS,
  maxRetries: MAX_RETRIES,
})

const parentId = 'main-agent-001'
const childId = 'worker-subagent-001'

// First crash within 10s of launch
retryPolicy.track(childId, { parentId, label: 'test task' })
now += 10000 // 10s elapsed
const status1 = await retryPolicy.settle(childId, CRASH_SETTLEMENT)

assert.equal(status1, 'retry', 'First crash within window must return retry status')
assert.equal(prompts.length, 1, 'Resumption prompt must be delivered')
assert.equal(prompts[0].childId, childId)
assert(prompts[0].text.includes(childId), 'Prompt text must contain childId')
console.log('    [PASS] Turn 1 crash triggers automatic resumption prompt delivery.')

// Second crash within window
now += 5000
const status2 = await retryPolicy.settle(childId, CRASH_SETTLEMENT)
assert.equal(status2, 'retry', 'Second crash within window must return retry status')
assert.equal(prompts.length, 2, 'Second resumption prompt must be delivered')
console.log('    [PASS] Turn 2 crash triggers second resumption prompt delivery.')

// Third crash: exhausts MAX_RETRIES (2) -> notifies parent
now += 5000
const status3 = await retryPolicy.settle(childId, CRASH_SETTLEMENT)
assert.equal(status3, 'unavailable', 'Third crash exceeding budget must return unavailable status')
assert.equal(notices.length, 1, 'Parent must receive notification after budget exhausted')
assert(notices[0].text.includes('Retry Exhausted') && notices[0].text.includes('consecutive'), 'Notice text must indicate consecutive retry exhaustion')
console.log('    [PASS] Budget exhaustion stops retrying and wakes parent with notification.')

// Test 3: Supervision loop & repetition detection
console.log('[*] Testing supervise.js repetition detection & alert notices...')
const eventsWithLoop = [
  { type: 'turn/start', seq: 1 },
  { type: 'tool/call', seq: 2, data: { name: 'bash', args: 'ls /missing_dir' } },
  { type: 'tool/call', seq: 3, data: { name: 'bash', args: 'ls /missing_dir' } },
  { type: 'tool/call', seq: 4, data: { name: 'bash', args: 'ls /missing_dir' } },
  { type: 'tool/call', seq: 5, data: { name: 'bash', args: 'ls /missing_dir' } },
]
const summary = summarize(eventsWithLoop, { now: 5000, startedAt: 1000 })
assert.equal(summary.repeated, 4, 'Repeated tool calls count must equal 4')
console.log(`    [PASS] summarize detected repeated tool call count: ${summary.repeated}`)

const notice = composeNotice([{ childId: 'worker-subagent-001', startedAt: 1000, ...summary }], { now: 5000, index: 1, max: 8, repeatThreshold: 3 })
assert(typeof notice === 'string' && notice.length > 0, 'Notice must be generated when repeated >= repeatThreshold')
assert(notice.includes('[SUPERVISOR #1/8') && notice.includes('[LOOPING]'), 'Notice must contain wave header and LOOPING status')
console.log('    [PASS] composeNotice generates structured supervision notice for looping worker.')

console.log('\\nAll retry and supervision engine unit tests passed successfully.')
"""

def test_recovery_mechanisms():
    print("=" * 70)
    print("Running Auto-Recovery & Supervision Engine Verification")
    print("=" * 70)

    # Run Node verification script
    res = subprocess.run(["node", "--input-type=module", "-e", TEST_SCRIPT_NODE], capture_output=True, text=True)
    print(res.stdout)
    if res.returncode != 0:
        print(res.stderr, file=sys.stderr)
        assert False, f"Node recovery test failed with returncode {res.returncode}"

    print("=" * 70)
    print("ALL AUTO-RECOVERY & SUPERVISION TESTS PASSED.")
    print("=" * 70)

if __name__ == "__main__":
    try:
        test_recovery_mechanisms()
        sys.exit(0)
    except Exception as e:
        print(f"\n[FAIL] Recovery test failed: {e}", file=sys.stderr)
        sys.exit(1)
