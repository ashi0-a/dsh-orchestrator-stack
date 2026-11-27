#!/usr/bin/env python3
"""
Test DSH Web Profile on Port 3080 & Orchestrator Configuration.
"""
import sys
import re
import socket
import urllib.request
import urllib.error
import subprocess
import json

DSH_PORT = 3080
LOG_FILE = "/home/ashi/.dsh/dsh-web.log"
PACKAGE_JSON = "/home/ashi/.dsh/profiles/web/package.json"
PATCH_ACTIVE = "/home/ashi/.dsh/profiles/web/cordis.patch.yml"

def test_port_listening():
    print(f"[*] Checking TCP port {DSH_PORT} listening...")
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(3.0)
    result = sock.connect_ex(("127.0.0.1", DSH_PORT))
    sock.close()
    assert result == 0, f"Port {DSH_PORT} is not accepting connections (code: {result})"
    print(f"    [PASS] Port {DSH_PORT} is open and listening.")

def get_launch_token():
    for source in ("journal", "file"):
        try:
            if source == "journal":
                res = subprocess.run(
                    ["journalctl", "--user", "-u", "dsh-web.service", "-n", "120", "--no-pager"],
                    capture_output=True,
                    text=True,
                )
                content = res.stdout
            else:
                with open(LOG_FILE, "r", encoding="utf-8") as f:
                    content = f.read()
            tokens = re.findall(r"http://127\.0\.0\.1:3080/\?token=([a-zA-Z0-9_\-]+)", content)
            if tokens:
                return tokens[-1]
        except Exception as e:
            print(f"    Warning reading token from {source}: {e}")
    return None

def test_http_endpoint():
    print("[*] Testing DSH Web HTTP endpoint...")
    token = get_launch_token()
    print(f"    Using token: {token[:10]}..." if token else "    No token found in log, testing root URL...")
    
    url = f"http://127.0.0.1:{DSH_PORT}/"
    if token:
        url += f"?token={token}"

    req = urllib.request.Request(url)
    try:
        # Don't automatically follow redirect to test the 303 auth redirect or 200 response
        class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = urllib.request.build_opener(NoRedirectHandler)
        resp = opener.open(req, timeout=5)
        status = resp.status
    except urllib.error.HTTPError as e:
        status = e.code

    print(f"    HTTP response status: {status}")
    assert status in (200, 303), f"Expected HTTP 200 or 303 from DSH web, got {status}"
    print("    [PASS] DSH Web HTTP endpoint responds correctly.")

def test_orchestrator_config():
    print("[*] Testing Orchestrator configuration in profile...")
    # 1. package.json check
    with open(PACKAGE_JSON, "r", encoding="utf-8") as f:
        pkg = json.load(f)
    assert "@sshirkit/dsh-orchestrator" in pkg.get("dependencies", {}), "Plugin not in dependencies"
    bundles = pkg.get("dsh", {}).get("profile", {}).get("bundles", [])
    assert "@sshirkit/dsh-orchestrator" in bundles, "Plugin not in dsh.profile.bundles"
    print("    [PASS] package.json dependencies and bundles correctly configured.")

    # 2. cordis.patch.yml check
    with open(PATCH_ACTIVE, "r", encoding="utf-8") as f:
        patch = f.read()
    assert "name: \"@sshirkit/dsh-orchestrator\"" in patch or "name: '@sshirkit/dsh-orchestrator'" in patch, "orchestrator not found in active patch"
    assert "workerProvider: sub2api" in patch or "workerProvider: 'sub2api'" in patch, "workerProvider not sub2api"
    assert "workerModel: gemini-4-hydrogen" in patch or "workerModel: 'gemini-4-hydrogen'" in patch, "workerModel not gemini-4-hydrogen"
    assert "octava" in patch and "deepseek-v4-flash-uncensored" in patch, "default model not octava/deepseek-v4-flash-uncensored"
    print("    [PASS] cordis.patch.yml has active orchestrator settings.")

    # 3. dsh-mode status CLI check
    res = subprocess.run(["/home/ashi/.gemini/antigravity/bin/dsh-mode", "status"], capture_output=True, text=True, check=True)
    assert "ORCHESTRATOR" in res.stdout, "dsh-mode status is not ORCHESTRATOR"
    assert "RUNNING" in res.stdout, "DSH Web UI is not RUNNING according to dsh-mode"
    print("    [PASS] dsh-mode status confirms active ORCHESTRATOR mode.")

if __name__ == "__main__":
    try:
        test_port_listening()
        test_http_endpoint()
        test_orchestrator_config()
        print("\nAll DSH Web & Orchestrator configuration tests passed successfully.")
        sys.exit(0)
    except Exception as e:
        print(f"\n[FAIL] DSH Web test failed: {e}", file=sys.stderr)
        sys.exit(1)
