#!/usr/bin/env bash
# One-shot gate: check-hardcode + node --test + selftest + negative control.
# Any non-zero exit, FAIL line, SKIP/PASS confusion, or skipped test makes the gate red.
set -uo pipefail
cd "$(dirname "$0")/.."

fail=0
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

step() { printf '\n== gate: %s ==\n' "$*"; }

step "check-hardcode"
if ! node scripts/check-hardcode.mjs; then
  echo "gate: check-hardcode FAILED"
  fail=1
fi

step "check-pack (real tarball allowlist + extracted content scan)"
if ! node scripts/check-pack.mjs; then
  echo "gate: check-pack FAILED"
  fail=1
fi

step "node --test test/**/*.test.mjs"
mapfile -t test_files < <(find test -type f -name '*.test.mjs' | sort)
if [ "${#test_files[@]}" -eq 0 ]; then
  echo "gate: no test files discovered under test/"
  fail=1
fi
test_out="$tmpdir/test.tap"
if ! node --test --test-reporter=tap "${test_files[@]}" >"$test_out" 2>&1; then
  echo "gate: node --test FAILED"
  fail=1
fi
cat "$test_out"
if ! grep -Eq '^# pass [1-9][0-9]*$' "$test_out"; then
  echo "gate: no passing tests found"
  fail=1
fi
if ! grep -Eq '^# fail 0$' "$test_out"; then
  echo "gate: test failures present"
  fail=1
fi
if ! grep -Eq '^# skipped 0$' "$test_out"; then
  echo "gate: skipped tests present or missing summary (SKIP does not count as green)"
  fail=1
fi
if ! grep -Eq '^# cancelled 0$' "$test_out"; then
  echo "gate: cancelled tests present"
  fail=1
fi
if ! grep -Eq '^# todo 0$' "$test_out"; then
  echo "gate: todo tests present"
  fail=1
fi

step "selftest"
selftest_out="$tmpdir/selftest.out"
if ! node bin/pi-session-rehome.mjs selftest >"$selftest_out" 2>&1; then
  echo "gate: selftest FAILED"
  fail=1
fi
cat "$selftest_out"
if grep -Eq '^FAIL ' "$selftest_out"; then
  echo "gate: selftest reported FAIL"
  fail=1
fi
if grep -Eq '^SKIP ' "$selftest_out"; then
  echo "gate: selftest reported SKIP (SKIP does not count as green)"
  fail=1
fi
if ! grep -Eq '^selftest: [1-9][0-9]* checks passed$' "$selftest_out"; then
  echo "gate: selftest summary missing"
  fail=1
fi

step "negative control (inject bad value must turn red)"
neg_out="$tmpdir/selftest-bad.out"
node bin/pi-session-rehome.mjs selftest --inject-bad >"$neg_out" 2>&1
neg_rc=$?
if [ "$neg_rc" -eq 0 ]; then
  echo "gate: negative control did NOT fail (injected bad value must turn red)"
  fail=1
else
  echo "gate: negative control correctly failed (exit $neg_rc)"
  grep -E '^(FAIL |selftest:)' "$neg_out" || true
fi
if ! grep -Eq '^FAIL ' "$neg_out"; then
  echo "gate: negative control produced no FAIL line"
  fail=1
fi

step "skip self-proof (injected SKIP must emit SKIP line and turn red)"
skip_out="$tmpdir/selftest-skip.out"
node bin/pi-session-rehome.mjs selftest --inject-skip >"$skip_out" 2>&1
skip_rc=$?
if [ "$skip_rc" -eq 0 ]; then
  echo "gate: SKIP self-proof did NOT fail (SKIP must not count as green)"
  fail=1
else
  echo "gate: SKIP self-proof correctly failed (exit $skip_rc)"
  grep -E '^(SKIP |selftest:)' "$skip_out" || true
fi
if ! grep -Eq '^SKIP ' "$skip_out"; then
  echo "gate: SKIP self-proof produced no SKIP line"
  fail=1
fi
if grep -Eq '^selftest: [1-9][0-9]* checks passed$' "$skip_out"; then
  echo "gate: SKIP self-proof reported all checks passed"
  fail=1
fi

printf '\n== gate result ==\n'
if [ "$fail" -eq 0 ]; then
  echo "GREEN"
else
  echo "RED"
fi
exit "$fail"
