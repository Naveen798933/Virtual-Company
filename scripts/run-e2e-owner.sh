#!/usr/bin/env bash
set -euo pipefail

EMAIL="naveenkota68@gmail.com"
BASE="https://virtual-company-backend.onrender.com"

echo "Authenticating owner account: $EMAIL"
read -r -s -p "Enter password (input hidden): " PASSWORD
echo ""

if [ -z "$PASSWORD" ]; then
  echo "❌ Password cannot be empty."
  exit 1
fi

LOGIN_PAYLOAD=$(node -e '
  const [email, password] = process.argv.slice(1);
  console.log(JSON.stringify({ email, password }));
' "$EMAIL" "$PASSWORD")
unset PASSWORD

LOGIN_RES=$(curl -sS -w "\nHTTP_STATUS:%{http_code}" -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -H "X-Requested-With: XMLHttpRequest" \
  -d "$LOGIN_PAYLOAD")
unset LOGIN_PAYLOAD

LOGIN_STATUS=$(echo "$LOGIN_RES" | tail -n1 | cut -d: -f2)
LOGIN_BODY=$(echo "$LOGIN_RES" | sed '$d')

if [ "$LOGIN_STATUS" != "200" ]; then
  echo "❌ Login failed (HTTP $LOGIN_STATUS): $LOGIN_BODY"
  exit 1
fi

TOKEN=$(echo "$LOGIN_BODY" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.accessToken || "");')
if [ -z "$TOKEN" ]; then
  echo "❌ No accessToken returned."
  exit 1
fi
echo "✅ Authenticated as $EMAIL (JWT received)"

echo "🚀 Submitting autonomous project..."
GEN_RES=$(curl -sS -w "\nHTTP_STATUS:%{http_code}" -X POST "$BASE/api/projects/autonomous" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Requested-With: XMLHttpRequest" \
  -d '{"title":"V3.7 Live Water Tracker","description":"Simple REST API and UI for tracking daily water intake.","fastMode":true}')

GEN_STATUS=$(echo "$GEN_RES" | tail -n1 | cut -d: -f2)
GEN_BODY=$(echo "$GEN_RES" | sed '$d')
echo "Submit HTTP Status: $GEN_STATUS"
echo "Response: $GEN_BODY"

JOB_ID=$(echo "$GEN_BODY" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.jobId || "");')
if [ -z "$JOB_ID" ]; then
  echo "❌ No jobId returned."
  exit 1
fi

echo "⏳ Polling BullMQ job $JOB_ID..."
for i in $(seq 1 30); do
  sleep 2
  JOB_BODY=$(curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/api/jobs/$JOB_ID")
  STATUS=$(echo "$JOB_BODY" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); const j=d.job||d; console.log(j.status || "UNKNOWN");')
  PROGRESS=$(echo "$JOB_BODY" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); const j=d.job||d; console.log(j.progress_pct ?? j.progress ?? "n/a");')
  echo "  Poll $i: status=$STATUS progress=$PROGRESS"
  if [ "$STATUS" = "COMPLETED" ] || [ "$STATUS" = "FAILED" ]; then
    echo "Final Job Payload: $JOB_BODY"
    break
  fi
done
