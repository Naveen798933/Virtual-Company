#!/usr/bin/env bash
set -euo pipefail

EMAIL="naveenkota68@gmail.com"
NAME="Kota Naveen"
ORG="Virtual Company"
API_URL="https://virtual-company-backend.onrender.com/api/auth/register"

echo "Registering owner account: $EMAIL ($NAME) in organization: $ORG"
read -r -s -p "Enter password (input hidden): " PASSWORD
echo ""

if [ -z "$PASSWORD" ]; then
  echo "❌ Password cannot be empty."
  exit 1
fi

PAYLOAD=$(node -e '
  const [email, name, tenantName, password] = process.argv.slice(1);
  console.log(JSON.stringify({ email, name, tenantName, password }));
' "$EMAIL" "$NAME" "$ORG" "$PASSWORD")

unset PASSWORD

RESPONSE=$(curl -sS -w "\nHTTP_STATUS:%{http_code}" -X POST "$API_URL" \
  -H "Content-Type: application/json" \
  -H "X-Requested-With: XMLHttpRequest" \
  -d "$PAYLOAD")

unset PAYLOAD

HTTP_STATUS=$(echo "$RESPONSE" | tail -n1 | cut -d: -f2)
BODY=$(echo "$RESPONSE" | sed '$d')

echo "HTTP Status: $HTTP_STATUS"
echo "Response: $BODY"
