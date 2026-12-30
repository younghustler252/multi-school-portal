#!/usr/bin/env bash
# Summarise a failed `node --test` log. Test output is UNTRUSTED: it goes only into the step summary, as an indented
# code block. The workflow command printed to the runner is a fixed string with nothing interpolated.
log="${1:-}"
excerpt=""
if [ -r "$log" ]; then
  excerpt=$( { grep -E '^(ℹ|#) (tests|pass|fail|cancelled) [0-9]+' "$log"; sed -n '/failing tests:/,$p' "$log" | head -n 150; } 2>/dev/null )
  # Only totals (or nothing) means the reporter format was not recognised.
  if ! printf '%s\n' "$excerpt" | grep -q 'failing tests:'; then excerpt=""; fi
fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### API tests failed"
    echo
    if [ -n "$excerpt" ]; then printf '%s\n' "$excerpt" | head -c 20000 | sed 's/^/    /'
    else echo "The failing tests could not be extracted from the output. Open the job log of the API tests step."; fi
  } >> "$GITHUB_STEP_SUMMARY"
fi
if [ -n "$excerpt" ]; then echo "::error title=API tests failed::Failing tests are listed in the job summary and the job log."
else echo "::error title=API tests failed::Could not extract the failing tests. See the job log of the API tests step."; fi

# TEMPORARY diagnostic branch only
body=$(sed -n '/failing tests:/,$p' "$log" | grep -vE '^\s+at ' | head -c 3500 | sed 's/%/%25/g' | awk '{printf "%s%%0A", $0}')
echo "::error title=diag::$body"
