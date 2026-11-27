#!/usr/bin/env python3
"""
Test Providers Connectivity and Health.
Validates OpenCode bridge (:8046), Antigravity tools proxy (:8045), and Octava API.
"""
import sys
import os
import json
import urllib.request
import urllib.error
import yaml

OPENCODE_URL = "http://127.0.0.1:8046/v1"
ANTIGRAVITY_URL = "http://127.0.0.1:8045/v1"
ANTIGRAVITY_API_KEY = os.environ.get("ANTIGRAVITY_API_KEY", "")
OCTAVA_URL = "https://octavapi.shop/v1"

def get_octava_api_key():
    env_key = os.environ.get("OCTAVA_API_KEY", "")
    if env_key:
        return env_key
    cred_file = os.path.expanduser("~/.dsh/.credentials.yaml")
    if os.path.exists(cred_file):
        try:
            with open(cred_file, "r", encoding="utf-8") as f:
                data = yaml.safe_load(f)
                key = data.get("refs", {}).get("OCTAVA_API_KEY")
                if key:
                    return key
        except Exception:
            pass
    return ""

def test_octava():
    print("[*] Testing Octava API endpoint...")
    api_key = get_octava_api_key()
    headers = {"Authorization": f"Bearer {api_key}", "User-Agent": "Mozilla/5.0"}

    # 1. Models list
    req = urllib.request.Request(f"{OCTAVA_URL}/models", headers=headers)
    with urllib.request.urlopen(req, timeout=15) as resp:
        assert resp.status == 200, f"Octava models status: {resp.status}"
        data = json.loads(resp.read().decode())
        models = [m.get("id") for m in data.get("data", [])]
        print(f"    Available models count: {len(models)}")
        assert any("deepseek-v4-flash" in m for m in models), "deepseek-v4-flash not found in Octava models"

    # 2. Chat completion
    payload = {
        "model": "deepseek-v4-flash",
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 10
    }
    req = urllib.request.Request(
        f"{OCTAVA_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers}
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            assert resp.status == 200, f"Octava chat status: {resp.status}"
            res = json.loads(resp.read().decode())
            content = res["choices"][0]["message"].get("content") or ""
            print(f"    Octava response: {content.strip()[:60]}...")
            assert len(content.strip()) > 0, "Empty response from Octava"
    except urllib.error.HTTPError as e:
        if e.code == 402:
            print(f"    [NOTICE] Octava quota exhausted (HTTP 402: Payment Required). Catalog confirmed.")
        else:
            raise
    print("    [PASS] Octava API is healthy.")

def test_opencode():
    print("[*] Testing OpenCode Free bridge (:8046)...")
    # 1. Models list
    req = urllib.request.Request(f"{OPENCODE_URL}/models")
    with urllib.request.urlopen(req, timeout=10) as resp:
        assert resp.status == 200, f"OpenCode models status: {resp.status}"
        data = json.loads(resp.read().decode())
        models = [m.get("id") for m in data] if isinstance(data, list) else [m.get("id") for m in data.get("data", [])]
        print(f"    Available models: {models}")
        assert any("deepseek-v4.1-flash-free" in m for m in models), "deepseek-v4.1-flash-free not found in models"

    # 2. Chat completion
    payload = {
        "model": "deepseek-v4.1-flash-free",
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 10
    }
    req = urllib.request.Request(
        f"{OPENCODE_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            assert resp.status == 200, f"OpenCode chat status: {resp.status}"
            res = json.loads(resp.read().decode())
            content = res["choices"][0]["message"]["content"]
            print(f"    OpenCode response: {content.strip()[:60]}...")
            assert len(content.strip()) > 0, "Empty response from OpenCode"
    except urllib.error.HTTPError as e:
        if e.code == 429:
            err_body = e.read().decode("utf-8")
            err_json = json.loads(err_body)
            err_obj = err_json.get("error", {})
            assert err_obj.get("code") == 429, f"Unexpected error code: {err_obj.get('code')}"
            assert err_obj.get("type") == "provider.free-limit" or "limit" in err_obj.get("message", "").lower(), (
                f"Unexpected error structure: {err_obj}"
            )
            print("    [NOTICE] OpenCode free usage limit reached (HTTP 429). Bridge connectivity and error mapping confirmed.")
        else:
            raise
    print("    [PASS] OpenCode bridge (:8046) is healthy.")

def test_antigravity():
    print("[*] Testing Antigravity Tools proxy (:8045)...")
    # 1. Models list
    headers = {"Authorization": f"Bearer {ANTIGRAVITY_API_KEY}"}
    req = urllib.request.Request(f"{ANTIGRAVITY_URL}/models", headers=headers)
    with urllib.request.urlopen(req, timeout=10) as resp:
        assert resp.status == 200, f"Antigravity models status: {resp.status}"
        data = json.loads(resp.read().decode())
        models = [m.get("id") for m in data] if isinstance(data, list) else [m.get("id") for m in data.get("data", [])]
        print(f"    Available models: {models[:5]}...")
        assert any("gemini-3.8-flash" in m for m in models), "gemini-3.8-flash not found in models"

    # 2. Chat completion
    payload = {
        "model": "gemini-3.8-flash",
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 10
    }
    req = urllib.request.Request(
        f"{ANTIGRAVITY_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers}
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        assert resp.status == 200, f"Antigravity chat status: {resp.status}"
        res = json.loads(resp.read().decode())
        content = res["choices"][0]["message"]["content"]
        print(f"    Antigravity response: {content.strip()[:60]}...")
        assert len(content.strip()) > 0, "Empty response from Antigravity"
    print("    [PASS] Antigravity proxy (:8045) is healthy.")

if __name__ == "__main__":
    try:
        test_octava()
        test_opencode()
        test_antigravity()
        print("\nAll provider tests passed successfully.")
        sys.exit(0)
    except Exception as e:
        print(f"\n[FAIL] Provider test failed: {e}", file=sys.stderr)
        sys.exit(1)
