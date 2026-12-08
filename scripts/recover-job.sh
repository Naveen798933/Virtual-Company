#!/usr/bin/env bash
set -euo pipefail

EMAIL="naveenkota68@gmail.com"
BASE="https://virtual-company-backend.onrender.com"
JOB_ID="${1:-job-127537c0-d}"
PROJECT_ID="${2:-proj-091d54ce}"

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
echo "✅ Authenticated. Inspecting job $JOB_ID and project $PROJECT_ID..."

JOB_BODY=$(curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/api/jobs/$JOB_ID")
echo "Current Job State: $JOB_BODY"

PROJ_BODY=$(curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/api/projects/$PROJECT_ID")
echo "Current Project State: $PROJ_BODY"
