#!/usr/bin/env python3
"""
End-to-End Live Test Suite against running DSH Web UI (127.0.0.1:3080).

Uses:
  - Orchestrator: sub2api / deepseek-v4.1-flash-free
  - Workers:      sub2api / gemini-4-hydrogen (reasoningEffort: low)
  - Workspace:    /tmp/dsh-e2e-suite/ (never touches user workspaces)

Never executes paid OctavaAPI completions.
"""

import glob
import http.cookiejar
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE_URL = "http://127.0.0.1:3080"
E2E_ROOT = "/tmp/dsh-e2e-suite"
SESSIONS_ROOT = os.environ.get("DSH_SESSIONS_ROOT") or os.path.expanduser("~/.dsh/sessions")

THINKING_TAG_RE = re.compile(r"</?(?:thinking|think|thought)>", re.IGNORECASE)
SENTINEL_RE = re.compile(r"<[｜|](?:begin|end)[▁_]+of[▁_]+sentence[｜|]>", re.IGNORECASE)
FORBIDDEN_SYSTEM_SNIPPETS = [
    "Check the [exit code:",
    "Use the read tool",
    "Use the glob tool",
    "Start independent delegations with `subagent`",
]


class DshClient:
    def __init__(self, base_url=BASE_URL):
        self.base_url = base_url
        logs = subprocess.check_output(
            ["journalctl", "--user", "-u", "dsh-web.service", "-n", "120", "--no-pager"],
            text=True,
        )
        tokens = re.findall(r"http://127\.0\.0\.1:3080/\?token=([a-zA-Z0-9_\-]+)", logs)
        if not tokens:
            raise RuntimeError("No DSH Web launch token found in journalctl")
        self.token = tokens[-1]
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPRedirectHandler(),
            urllib.request.HTTPCookieProcessor(self.cj),
        )
        resp = self.opener.open(f"{self.base_url}/?token={self.token}", timeout=10)
        if resp.status != 200:
            raise RuntimeError(f"Failed to authenticate to DSH Web: HTTP {resp.status}")
        self._rpc_seq = 0

    def rpc(self, method, args=None, timeout=45, param_key="request"):
        self._rpc_seq += 1
        rpc_id = f"e2e-{self._rpc_seq}-{uuid.uuid4().hex[:6]}"
        wrapped_args = {} if args is None else ({param_key: args} if param_key else args)
        body = {
            "type": "client-request",
            "rpcId": rpc_id,
            "method": method,
            "payload": {"args": wrapped_args},
        }
        req = urllib.request.Request(
            f"{self.base_url}/api/{method}",
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Origin": self.base_url,
            },
            method="POST",
        )
        with self.opener.open(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        res = data.get("result") or {}
        if not res.get("ok"):
            err = res.get("error") or {}
            raise RuntimeError(f"RPC {method} failed: {err.get('code')}: {err.get('message')} ({err.get('details')})")
        return res.get("value")

    def create_session(self, cwd, agent_preset="orchestrator"):
        val = self.rpc("session/create", {"cwd": cwd, "agentPreset": agent_preset})
        return val["sessionId"]

    def select_model(self, session_id, provider, model, reasoning_effort=None):
        args = {"sessionId": session_id, "provider": provider, "model": model}
        if reasoning_effort:
            args["reasoningEffort"] = reasoning_effort
        return self.rpc("session/selectModel", args)

    def send_prompt(self, session_id, text):
        return self.rpc(
            "session/prompt",
            {
                "requestId": f"req-{uuid.uuid4().hex[:12]}",
                "sessionId": session_id,
                "mode": "queue",
                "content": [{"type": "text", "text": text}],
                "clientTimeZone": "Europe/Moscow",
            },
        )

    def get_state(self, session_id):
        return self.rpc("session/state", {"sessionId": session_id})

    def list_sessions(self):
        res = self.rpc("session/list", {}, param_key="_request")
        return res.get("items") or []

    def get_events(self, session_id, parent_session_id=None, max_messages=200):
        if parent_session_id:
            address = {
                "kind": "subagent",
                "parentSessionId": parent_session_id,
                "childSessionId": session_id,
            }
        else:
            address = {"kind": "session", "sessionId": session_id}
        res = self.rpc(
            "session/events",
            {"address": address, "maxMessages": max_messages},
        )
        return res

    def wait_settled(self, session_id, timeout_s=180, require_assistant=True):
        deadline = time.time() + timeout_s
        last_status = None
        while time.time() < deadline:
            state = self.get_state(session_id)
            sessions = self.list_sessions()
            active_children = [
                s
                for s in sessions
                if s.get("parentSessionId") == session_id and s.get("running")
            ]
            last_status = (state.get("running"), len(state.get("queue") or []), len(active_children))
            if not state.get("running") and not state.get("queue") and not active_children:
                # Double-check after 2s in case a subagent settlement turn is about to wake parent
                time.sleep(2.0)
                state2 = self.get_state(session_id)
                sessions2 = self.list_sessions()
                active_children2 = [
                    s
                    for s in sessions2
                    if s.get("parentSessionId") == session_id and s.get("running")
                ]
                if not state2.get("running") and not state2.get("queue") and not active_children2:
                    if not require_assistant:
                        return state2
                    ev_lines = read_session_jsonl(session_id)
                    has_assistant = any(e.get("type") == "assistant/message" for e in ev_lines)
                    has_turn_end = any(e.get("type") == "turn/end" for e in ev_lines)
                    if has_assistant or has_turn_end:
                        return state2
            time.sleep(2.0)
        raise TimeoutError(f"Session {session_id} did not settle within {timeout_s}s; last={last_status}")


def find_session_file(session_id):
    matches = glob.glob(f"{SESSIONS_ROOT}/*/{session_id}/session.v4.jsonl*")
    return matches[0] if matches else None


def read_session_jsonl(session_id):
    path = find_session_file(session_id)
    if not path:
        return []
    if path.endswith(".zstd"):
        raw = subprocess.run(["zstd", "-dc", path], capture_output=True, text=True, check=True).stdout
    else:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            raw = f.read()
    events = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        events.append(json.loads(line))
    return events


def find_child_session_ids(parent_session_id):
    children = []
    for sp in glob.glob(f"{SESSIONS_ROOT}/*/*/session.v4.jsonl*"):
        sid = os.path.basename(os.path.dirname(sp))
        try:
            events = read_session_jsonl(sid)
        except Exception:
            continue
        if events and events[0].get("parentSession") == parent_session_id:
            children.append(sid)
    return children


def inspect_events(events):
    system_texts = []
    contexts = []
    header_configs = []
    tool_calls = []
    tool_results = []
    visible_assistant_texts = []
    thinking_leaks = []
    sentinel_leaks = []
    turn_ends = []
    retries = []

    for ev in events:
        t = ev.get("type")
        d = ev.get("data") if isinstance(ev.get("data"), dict) else {}
        if t == "system/message":
            msg = d.get("message") if isinstance(d.get("message"), dict) else d
            content = msg.get("content") or []
            txt = "".join(p.get("text", "") for p in content if isinstance(p, dict) and isinstance(p.get("text"), str))
            system_texts.append(txt)
        elif t == "request/context":
            contexts.append({k: d.get(k) for k in ("provider", "model", "reasoningEffort") if k in d})
        elif t == "request/header":
            header = d.get("header") if isinstance(d.get("header"), dict) else {}
            cfg = header.get("config") if isinstance(header.get("config"), dict) else None
            if cfg:
                header_configs.append({k: cfg.get(k) for k in ("provider", "model", "reasoningEffort") if k in cfg})
        elif t == "tool/call":
            args = d.get("arguments")
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except Exception:
                    pass
            tool_calls.append({"name": d.get("name"), "arguments": args})
        elif t == "tool/result":
            msg = d.get("message") or {}
            content = msg.get("content") or []
            txt = "".join(p.get("text", "") for p in content if isinstance(p, dict) and isinstance(p.get("text"), str))
            tool_results.append({"isError": bool(msg.get("isError")), "text": txt})
        elif t == "assistant/message":
            msg = d.get("message") or {}
            for p in msg.get("content") or []:
                if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str):
                    txt = p["text"]
                    visible_assistant_texts.append(txt)
                    if THINKING_TAG_RE.search(txt):
                        thinking_leaks.append(txt[:200])
                    if SENTINEL_RE.search(txt):
                        sentinel_leaks.append(txt[:200])
        elif t == "turn/end":
            turn_ends.append(d)
        elif t == "llm/retry":
            retries.append(d)

    return {
        "system_texts": system_texts,
        "contexts": contexts,
        "header_configs": header_configs,
        "tool_calls": tool_calls,
        "tool_results": tool_results,
        "visible_texts": visible_assistant_texts,
        "thinking_leaks": thinking_leaks,
        "sentinel_leaks": sentinel_leaks,
        "turn_ends": turn_ends,
        "retries": retries,
    }


def setup_workspace():
    if os.path.exists(E2E_ROOT):
        shutil.rmtree(E2E_ROOT)
    os.makedirs(f"{E2E_ROOT}/repo", exist_ok=True)
    with open(f"{E2E_ROOT}/repo/alpha.py", "w", encoding="utf-8") as f:
        f.write("def calc_alpha():\n    return 42\n")
    with open(f"{E2E_ROOT}/repo/beta.py", "w", encoding="utf-8") as f:
        f.write("def calc_beta():\n    return 99\n")

    os.makedirs(f"{E2E_ROOT}/wave_proj", exist_ok=True)
    with open(f"{E2E_ROOT}/wave_proj/README.md", "w", encoding="utf-8") as f:
        f.write(
            "# Wave Test Project\n\n"
            "Build the following Python package cleanly using waves:\n"
            "1. `mod_a/__init__.py` (empty) and `mod_a/math_ops.py`: `def add(a, b): return a + b`\n"
            "2. `mod_b/__init__.py` (empty) and `mod_b/text_ops.py`: `def shout(s): return s.upper()`\n"
            "3. `main.py`: imports `add` from `mod_a.math_ops` and `shout` from `mod_b.text_ops`; defines `def format_sum(a, b): return shout(f'sum={add(a, b)}')`\n"
            "4. `test_main.py`: standard `unittest.TestCase` testing `add(2, 3) == 5`, `shout('hi') == 'HI'`, and `format_sum(2, 3) == 'SUM=5'`.\n"
        )

    os.makedirs(f"{E2E_ROOT}/switch_test", exist_ok=True)

    os.makedirs(f"{E2E_ROOT}/batch_proj", exist_ok=True)
    with open(f"{E2E_ROOT}/batch_proj/item1.txt", "w", encoding="utf-8") as f:
        f.write("price=10\n")
    with open(f"{E2E_ROOT}/batch_proj/item2.txt", "w", encoding="utf-8") as f:
        f.write("price=25\n")


def test_e2e_1_readonly_scout_and_clean_prompt(client):
    print("\n" + "=" * 70)
    print("[E2E-1] Clean System Prompt + Read-Only Scout (writeScope: [])")
    print("=" * 70)
    sid = client.create_session(f"{E2E_ROOT}/repo", "orchestrator")
    client.select_model(sid, "sub2api", "deepseek-v4.1-flash-free")
    client.send_prompt(
        sid,
        "Inspect alpha.py and beta.py in this workspace (read-only) using delegate with writeScope=[] and tell me the exact function names and return values.",
    )
    client.wait_settled(sid, timeout_s=120)

    ev = inspect_events(read_session_jsonl(sid))
    children = find_child_session_ids(sid)
    print(f"  root session: {sid}")
    print(f"  contexts: {ev['contexts']}")
    print(f"  tool_calls: {[(c['name'], c['arguments'].get('writeScope') if isinstance(c['arguments'], dict) else None) for c in ev['tool_calls']]}")
    print(f"  child sessions: {children}")
    print(f"  final answer preview: {ev['visible_texts'][-1][:300] if ev['visible_texts'] else '<NONE>'}")

    assert ev["system_texts"], "Missing system/message in root log"
    sys_full = "\n".join(ev["system_texts"])
    for forbidden in FORBIDDEN_SYSTEM_SNIPPETS:
        assert forbidden not in sys_full, f"Forbidden tool prompt leaked into system/message: {forbidden!r}"

    disallowed = [c["name"] for c in ev["tool_calls"] if c["name"] in ("bash", "read", "write", "edit", "glob", "grep", "subagent")]
    assert not disallowed, f"Orchestrator called disallowed tool(s): {disallowed}"

    delegate_calls = [c for c in ev["tool_calls"] if c["name"] == "delegate"]
    assert delegate_calls, "Orchestrator never called delegate!"
    assert any(
        isinstance(c["arguments"], dict) and c["arguments"].get("writeScope") == []
        for c in delegate_calls
    ), f"Expected read-only writeScope=[]; got {delegate_calls}"

    assert not ev["sentinel_leaks"], f"Sentinel token leaked in root answer: {ev['sentinel_leaks']}"
    assert children, "Expected at least one child subagent session"

    for cid in children:
        cev = inspect_events(read_session_jsonl(cid))
        print(f"  child {cid} header_configs: {cev['header_configs']} thinking_leaks={len(cev['thinking_leaks'])}")
        assert any(
            c.get("provider") == "sub2api" and c.get("model") == "gemini-4-hydrogen" and c.get("reasoningEffort") == "low"
            for c in cev["header_configs"]
        ), f"Child {cid} did not use sub2api/gemini-4-hydrogen (low): {cev['header_configs']}"
        assert not cev["thinking_leaks"], f"Child {cid} leaked <thinking> tags into visible text: {cev['thinking_leaks']}"

    full_reply = "\n".join(ev["visible_texts"])
    assert "calc_alpha" in full_reply and "42" in full_reply, f"Missing calc_alpha/42 in reply: {full_reply}"
    assert "calc_beta" in full_reply and "99" in full_reply, f"Missing calc_beta/99 in reply: {full_reply}"
    print("  [PASS] E2E-1 verified cleanly.")


def test_e2e_2_parallel_wave_and_barrier(client):
    print("\n" + "=" * 70)
    print("[E2E-2] Parallel Disjoint Wave + Integration Barrier Wave")
    print("=" * 70)
    cwd = f"{E2E_ROOT}/wave_proj"
    sid = client.create_session(cwd, "orchestrator")
    client.select_model(sid, "sub2api", "deepseek-v4.1-flash-free")
    client.send_prompt(
        sid,
        "Implement the project in README.md strictly in Waves:\n"
        "- Wave 1: dispatch two parallel workers via `delegate` with disjoint `writeScope`: one for `[\"mod_a/\"]` and one for `[\"mod_b/\"]`.\n"
        "- Wave 2 (after Wave 1 completes): dispatch a single worker with `writeScope: [\"main.py\", \"test_main.py\"]` to create `main.py` and `test_main.py` and run `python3 -m unittest`.\n"
        "Report the test results concisely.",
    )
    client.wait_settled(sid, timeout_s=240)

    ev = inspect_events(read_session_jsonl(sid))
    children = find_child_session_ids(sid)
    print(f"  root session: {sid}, children={len(children)}")
    print(f"  tool_calls: {[(c['name'], c['arguments'].get('writeScope') if isinstance(c['arguments'], dict) else None) for c in ev['tool_calls']]}")
    conflicts = [r for r in ev["tool_results"] if r["isError"] and "write-scope-conflict" in r["text"]]
    print(f"  write-scope-conflicts={len(conflicts)} retries={len(ev['retries'])} sentinels={len(ev['sentinel_leaks'])}")

    for fname in ("mod_a/math_ops.py", "mod_b/text_ops.py", "main.py", "test_main.py"):
        fpath = os.path.join(cwd, fname)
        assert os.path.isfile(fpath), f"Expected file not created: {fpath}"

    res = subprocess.run(
        ["python3", "-m", "unittest", "discover", "-s", cwd],
        cwd=cwd,
        capture_output=True,
        text=True,
    )
    print("  unittest rc=", res.returncode, "\n", res.stderr.strip())
    assert res.returncode == 0, f"Generated unit tests failed: {res.stderr}"

    assert not conflicts, f"Unexpected write-scope-conflict errors: {conflicts}"
    assert not ev["sentinel_leaks"], f"Sentinel token leaked: {ev['sentinel_leaks']}"
    for cid in children:
        cev = inspect_events(read_session_jsonl(cid))
        assert any(
            c.get("provider") == "sub2api" and c.get("model") == "gemini-4-hydrogen" and c.get("reasoningEffort") == "low"
            for c in cev["header_configs"]
        ), f"Child {cid} did not use sub2api/gemini-4-hydrogen (low): {cev['header_configs']}"
        assert not cev["thinking_leaks"], f"Child {cid} leaked <thinking> tags: {cev['thinking_leaks']}"

    print("  [PASS] E2E-2 verified cleanly.")


def test_e2e_3_live_model_switch(client):
    print("\n" + "=" * 70)
    print("[E2E-3] Live On-The-Fly Model Switch (session/selectModel)")
    print("=" * 70)
    sid = client.create_session(f"{E2E_ROOT}/switch_test", "orchestrator")
    client.select_model(sid, "sub2api", "gemini-4-hydrogen", "low")
    client.send_prompt(sid, "Reply ONLY with exact token PING1.")
    client.wait_settled(sid, timeout_s=90)

    ev1 = inspect_events(read_session_jsonl(sid))
    assert any(c.get("model") == "gemini-4-hydrogen" for c in ev1["contexts"]), f"Turn 1 context mismatch: {ev1['contexts']}"
    assert not ev1["thinking_leaks"], f"Turn 1 leaked <thinking>: {ev1['thinking_leaks']}"
    assert any("PING1" in t for t in ev1["visible_texts"]), f"Missing PING1: {ev1['visible_texts']}"

    # Switch live on the fly to deepseek-v4.1-flash-free
    client.select_model(sid, "sub2api", "deepseek-v4.1-flash-free")
    client.send_prompt(sid, "Reply ONLY with exact token PING2.")
    client.wait_settled(sid, timeout_s=90)

    ev2 = inspect_events(read_session_jsonl(sid))
    print(f"  contexts across switch: {ev2['contexts']}")
    assert any(c.get("model") == "deepseek-v4.1-flash-free" for c in ev2["contexts"]), f"Turn 2 did not switch to deepseek-v4.1-flash-free: {ev2['contexts']}"
    assert not ev2["sentinel_leaks"], f"Sentinel token leaked in Turn 2: {ev2['sentinel_leaks']}"
    assert any("PING2" in t for t in ev2["visible_texts"][len(ev1["visible_texts"]):]), f"Missing PING2: {ev2['visible_texts']}"
    print("  [PASS] E2E-3 verified cleanly.")


def test_e2e_4_orchestrate_readonly_fanout(client):
    print("\n" + "=" * 70)
    print("[E2E-4] orchestrate Read-Only Fan-Out (writeScope: [])")
    print("=" * 70)
    cwd = f"{E2E_ROOT}/batch_proj"
    sid = client.create_session(cwd, "orchestrator")
    client.select_model(sid, "sub2api", "deepseek-v4.1-flash-free")
    client.send_prompt(
        sid,
        'Call `orchestrate` once with `writeScope: []`, `items: ["item1.txt", "item2.txt"]`, `maxConcurrency: 2`, '
        'and a single stage named "extract" with schema `{"type":"object","properties":{"file":{"type":"string"},"price":{"type":"integer"}},"required":["file","price"],"additionalProperties":false}` '
        'that instructs the worker to read the file named by the item and return `{"file": ..., "price": <integer>}`. '
        'Then reply with the exact integer sum of the prices.',
    )
    client.wait_settled(sid, timeout_s=180)

    ev = inspect_events(read_session_jsonl(sid))
    children = find_child_session_ids(sid)
    orch_calls = [c for c in ev["tool_calls"] if c["name"] == "orchestrate"]
    print(f"  orchestrate calls: {len(orch_calls)}, tool errors: {[r for r in ev['tool_results'] if r['isError']]}")
    print(f"  final answer: {ev['visible_texts'][-1][:300] if ev['visible_texts'] else '<NONE>'}")

    assert orch_calls, f"Expected orchestrate tool call; got {[c['name'] for c in ev['tool_calls']]}"
    assert not any(c["name"] == "delegate" for c in ev["tool_calls"]), (
        f"Orchestrator redundantly fell back to delegate after orchestrate: {ev['tool_calls']}"
    )
    assert any(
        isinstance(c["arguments"], dict) and c["arguments"].get("writeScope") == []
        for c in orch_calls
    ), f"Expected writeScope: []; got {orch_calls}"
    assert not any(r["isError"] for r in ev["tool_results"]), f"Unexpected tool errors: {ev['tool_results']}"
    assert any(
        "item1.txt" in r["text"] and "10" in r["text"] and "25" in r["text"]
        for r in ev["tool_results"]
    ), f"Expected orchestrate tool/result to expose item results directly; got {ev['tool_results']}"
    assert not ev["sentinel_leaks"], f"Sentinel token leaked: {ev['sentinel_leaks']}"
    for cid in children:
        cev = inspect_events(read_session_jsonl(cid))
        assert any(
            c.get("provider") == "sub2api" and c.get("model") == "gemini-4-hydrogen" and c.get("reasoningEffort") == "low"
            for c in cev["header_configs"]
        ), f"Child {cid} did not use sub2api/gemini-4-hydrogen (low): {cev['header_configs']}"
        assert not cev["thinking_leaks"], f"Child {cid} leaked <thinking>: {cev['thinking_leaks']}"

    full_reply = "\n".join(ev["visible_texts"])
    assert "35" in full_reply, f"Expected sum 35 in final reply; got {full_reply}"
    print("  [PASS] E2E-4 verified cleanly.")


def main():
    setup_workspace()
    client = DshClient()
    failures = []
    for name, fn in (
        ("E2E-1", test_e2e_1_readonly_scout_and_clean_prompt),
        ("E2E-2", test_e2e_2_parallel_wave_and_barrier),
        ("E2E-3", test_e2e_3_live_model_switch),
        ("E2E-4", test_e2e_4_orchestrate_readonly_fanout),
    ):
        try:
            fn(client)
        except Exception as e:
            print(f"  [FAIL] {name}: {e}", file=sys.stderr)
            failures.append((name, e))

    print("\n" + "=" * 70)
    if failures:
        print(f"E2E SUITE FINISHED WITH {len(failures)} FAILURE(S):", [f[0] for f in failures])
        sys.exit(1)
    print("ALL 4 LIVE E2E SCENARIOS PASSED.")
    print("=" * 70)


if __name__ == "__main__":
    main()
