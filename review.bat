@echo off
setlocal enabledelayedexpansion

set "MODEL=gemini-3.5-flash-lite"
if /I "%~1"=="strict" set "MODEL=gemini-3.8-flash"
if /I "%~1"=="final" set "MODEL=gemini-3.8-flash"

set "OUT=review_pack.txt"
set "RESULT=REVIEW_RESULT.md"

echo ================================================== > "%OUT%"
echo GUARDKO REVIEW PACK - %DATE% %TIME% >> "%OUT%"
echo MODEL: %MODEL% >> "%OUT%"
echo ================================================== >> "%OUT%"
echo. >> "%OUT%"

echo === 1. GIT STATUS === >> "%OUT%"
git status --short >> "%OUT%" 2>&1
echo. >> "%OUT%"

echo === 2. RECENT COMMITS === >> "%OUT%"
git log -n 5 --oneline >> "%OUT%" 2>&1
echo. >> "%OUT%"

echo === 3. GIT DIFF (STAGED + UNSTAGED) === >> "%OUT%"
git diff HEAD >> "%OUT%" 2>&1
echo. >> "%OUT%"

if exist services\brain-gateway\package.json (
  echo === 4. BRAIN GATEWAY TESTS === >> "%OUT%"
  pushd services\brain-gateway
  call npm test >> "..\..\%OUT%" 2>&1
  popd
  echo. >> "%OUT%"
)

if exist apps\vps-agent\go.mod (
  echo === 5. VPS AGENT GO TESTS === >> "%OUT%"
  pushd apps\vps-agent
  go test ./... >> "..\..\%OUT%" 2>&1
  popd
  echo. >> "%OUT%"
)

echo [Guardko Reviewer] Running Gemini CLI with model: %MODEL% ...
call gemini -m %MODEL% --approval-mode plan -p "Read GUARDKO_SPEC.md, ROADMAP.md, AGENT_RULES.md, and review_pack.txt. Act strictly as a senior code and security reviewer for Guardko (read-only, do not edit any files). Verify the current changes against GUARDKO_SPEC.md, OWASP Agentic security rules (no raw root shell, strict allowlists, Kella policy gate), and test results. Reply concisely in this exact format: VERDICT: APPROVED or CHANGES_REQUESTED, followed by numbered actionable fixes if CHANGES_REQUESTED." > "%RESULT%" 2>&1

type "%RESULT%"
echo.
echo [DONE] Review saved to %RESULT% (model: %MODEL%)
