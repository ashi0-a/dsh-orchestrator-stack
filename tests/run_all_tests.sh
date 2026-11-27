#!/usr/bin/env bash
set -euo pipefail

echo "================================================================================"
echo "RUNNING FULL VERIFICATION SUITE FOR DSH ORCHESTRATOR & WEB PROFILE"
echo "================================================================================"

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo ""
echo ">>> Suite 1: Provider Connectivity & Health"
python3 "${TESTS_DIR}/test_providers.py"

echo ""
echo ">>> Suite 2: DSH Web Profile on Port 3080 & Mode Verification"
python3 "${TESTS_DIR}/test_dsh_web.py"

echo ""
echo ">>> Suite 3: Worker Auto-Recovery & Supervision Engine"
python3 "${TESTS_DIR}/test_recovery.py"

echo ""
echo ">>> Suite 4: End-to-End Prompt Sanitization & Worker Context Isolation"
python3 "${TESTS_DIR}/test_sanitization.py"

echo ""
echo "================================================================================"
echo "ALL TEST SUITES PASSED SUCCESSFULLY!"
echo "================================================================================"
