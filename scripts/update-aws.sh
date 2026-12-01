#!/usr/bin/env bash
# Updates a CivicAI setup that was built BY HAND in the AWS console (docs/AWS-SETUP-GUIDE.md)
# to the latest code on GitHub. Run in AWS CloudShell, in the region where you built it:
#
#   git clone https://github.com/harmilan141/CivicAI.git   # first time only
#   cd CivicAI && git pull && bash scripts/update-aws.sh
#
# What it does:
#   1. uploads the latest Lambda code (infra/backend/app.py) to the civicai-api function
#   2. removes any old admin sign-up code (only the owner is admin, added by hand in Cognito)
#   3. refreshes the Lambda role's inline policy "civicai-permissions"
#   4. adds any missing API Gateway routes (with the Cognito JWT authorizer)
#   5. lets the website upload photos (photo bucket CORS), writes config.js from your real
#      resources, uploads the website and clears the CloudFront cache
#
# Optional overrides: AWS_REGION (default ap-southeast-2), FUNCTION_NAME, API_NAME, SITE_BUCKET
set -euo pipefail
cd "$(dirname "$0")/.."

REGION="${AWS_REGION:-ap-southeast-2}"
export AWS_DEFAULT_REGION="$REGION"
FUNCTION="${FUNCTION_NAME:-civicai-api}"
API_NAME="${API_NAME:-civicai-api}"
step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*"; exit 1; }

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
step "Account $ACCOUNT | region $REGION"

# ------------------------------------------------------------------ 1. Lambda code
CFG="$(aws lambda get-function-configuration --function-name "$FUNCTION" 2>/dev/null)" \
  || die "Lambda function '$FUNCTION' not found in $REGION. Set AWS_REGION or FUNCTION_NAME."
MODULE="$(jq -r '.Handler | split(".")[0]' <<<"$CFG")"
ROLE_NAME="$(jq -r '.Role | split("/") | last' <<<"$CFG")"
TABLE="$(jq -r '.Environment.Variables.REPORTS_TABLE // empty' <<<"$CFG")"
PHOTOS="$(jq -r '.Environment.Variables.PHOTO_BUCKET // empty' <<<"$CFG")"
POOL="$(jq -r '.Environment.Variables.USER_POOL_ID // empty' <<<"$CFG")"
OLD_CODE="$(jq -r '.Environment.Variables.ADMIN_SIGNUP_CODE // empty' <<<"$CFG")"
[ -n "$TABLE" ] && [ -n "$PHOTOS" ] && [ -n "$POOL" ] \
  || die "Lambda is missing REPORTS_TABLE / PHOTO_BUCKET / USER_POOL_ID environment variables (guide Step 7)."

step "Uploading Lambda code as $MODULE.py (handler $MODULE.handler)"
BUILD="$(mktemp -d)"
cp infra/backend/app.py "$BUILD/$MODULE.py"
(cd "$BUILD" && zip -q function.zip "$MODULE.py")
aws lambda update-function-code --function-name "$FUNCTION" --zip-file "fileb://$BUILD/function.zip" >/dev/null
aws lambda wait function-updated --function-name "$FUNCTION"

# ------------------------------------------------------------------ 2. single admin: no admin sign-up
if [ -n "$OLD_CODE" ]; then
  step "Removing the old admin sign-up code (admins are added only by hand in Cognito)"
  ENV_JSON="$(jq -c '{Variables: (.Environment.Variables | del(.ADMIN_SIGNUP_CODE))}' <<<"$CFG")"
  aws lambda update-function-configuration --function-name "$FUNCTION" --environment "$ENV_JSON" >/dev/null
  aws lambda wait function-updated --function-name "$FUNCTION"
fi

# ------------------------------------------------------------------ 3. IAM permissions
step "Updating permissions of role $ROLE_NAME (least privilege)"
POLICY="$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {"Sid": "ReportsTable", "Effect": "Allow",
     "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Scan", "dynamodb:Query"],
     "Resource": ["arn:aws:dynamodb:$REGION:$ACCOUNT:table/$TABLE",
                  "arn:aws:dynamodb:$REGION:$ACCOUNT:table/$TABLE/index/OwnerIndex"]},
    {"Sid": "Photos", "Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject"],
     "Resource": "arn:aws:s3:::$PHOTOS/uploads/*"},
    {"Sid": "AIImageLabels", "Effect": "Allow", "Action": "rekognition:DetectLabels", "Resource": "*"},
    {"Sid": "CheckAdminGroup", "Effect": "Allow",
     "Action": "cognito-idp:AdminListGroupsForUser",
     "Resource": "arn:aws:cognito-idp:$REGION:$ACCOUNT:userpool/$POOL"}
  ]
}
EOF
)"
aws iam put-role-policy --role-name "$ROLE_NAME" --policy-name civicai-permissions --policy-document "$POLICY"

# ------------------------------------------------------------------ 4. API Gateway routes
API_ID="$(aws apigatewayv2 get-apis --query "Items[?Name=='$API_NAME'].ApiId | [0]" --output text)"
[ "$API_ID" != None ] || die "HTTP API '$API_NAME' not found in $REGION. Set API_NAME."
API_URL="$(aws apigatewayv2 get-api --api-id "$API_ID" --query ApiEndpoint --output text)"
INTEGRATION="$(aws apigatewayv2 get-integrations --api-id "$API_ID" --query 'Items[0].IntegrationId' --output text)"
AUTHORIZER="$(aws apigatewayv2 get-authorizers --api-id "$API_ID" --query "Items[?AuthorizerType=='JWT'].AuthorizerId | [0]" --output text)"
[ "$AUTHORIZER" != None ] || die "No JWT authorizer on the API (guide Step 8.2)."

step "Checking API routes on $API_URL"
EXISTING="$(aws apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].RouteKey' --output text)"
for KEY in "GET /site" "PUT /site" "POST /uploads" "POST /analyze" "POST /reports" "GET /reports" \
           "GET /admin/reports" "PATCH /admin/reports/{id}"; do
  if grep -qxF "$KEY" <<<"$(tr '\t' '\n' <<<"$EXISTING")"; then continue; fi
  if [ "$KEY" = "GET /site" ]; then AUTH=(--authorization-type NONE)
  else AUTH=(--authorization-type JWT --authorizer-id "$AUTHORIZER"); fi
  aws apigatewayv2 create-route --api-id "$API_ID" --route-key "$KEY" \
    --target "integrations/$INTEGRATION" "${AUTH[@]}" >/dev/null
  echo "  added route: $KEY"
done
# The old admin sign-up route is no longer used: delete it if it exists.
CLAIM_ROUTE="$(aws apigatewayv2 get-routes --api-id "$API_ID" --query "Items[?RouteKey=='POST /admin/claim'].RouteId | [0]" --output text)"
if [ "$CLAIM_ROUTE" != None ]; then
  aws apigatewayv2 delete-route --api-id "$API_ID" --route-id "$CLAIM_ROUTE"
  echo "  removed route: POST /admin/claim"
fi
# Allow every route of this API to invoke the function (harmless if it already exists).
aws lambda add-permission --function-name "$FUNCTION" --statement-id civicai-api-all-routes \
  --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
  --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*" >/dev/null 2>&1 || true

# ------------------------------------------------------------------ 5. website
CLIENT="$(aws cognito-idp list-user-pool-clients --user-pool-id "$POOL" \
  --query "UserPoolClients[?ClientName=='civicai-web'].ClientId | [0]" --output text)"
[ "$CLIENT" != None ] || CLIENT="$(aws cognito-idp list-user-pool-clients --user-pool-id "$POOL" \
  --query 'UserPoolClients[0].ClientId' --output text)"

DISTS="$(aws cloudfront list-distributions --output json \
  | jq -c '[.DistributionList.Items[]? | {id: .Id, domain: .DomainName, origin: .Origins.Items[0].DomainName}]')"
if [ -n "${SITE_BUCKET:-}" ]; then
  DIST="$(jq -c --arg b "$SITE_BUCKET" '[.[] | select(.origin | startswith($b + "."))][0]' <<<"$DISTS")"
else
  DIST="$(jq -c '[.[] | select(.origin | test("civicai"; "i")) | select(.origin | test("photo"; "i") | not)][0]' <<<"$DISTS")"
fi
[ "$DIST" != null ] || die "Could not find the CloudFront distribution. Run: SITE_BUCKET=<your website bucket> bash scripts/update-aws.sh"
DIST_ID="$(jq -r .id <<<"$DIST")"
SITE_URL="https://$(jq -r .domain <<<"$DIST")"
SITE_BUCKET="$(jq -r '.origin | split(".s3")[0]' <<<"$DIST")"

step "Allowing $SITE_URL to upload photos to s3://$PHOTOS (CORS)"
aws s3api put-bucket-cors --bucket "$PHOTOS" --cors-configuration   "{\"CORSRules\":[{\"AllowedOrigins\":[\"$SITE_URL\"],\"AllowedMethods\":[\"POST\",\"GET\"],\"AllowedHeaders\":[\"*\"],\"MaxAgeSeconds\":3000}]}"

step "Uploading website to s3://$SITE_BUCKET"
mkdir -p "$BUILD/site"
cp -r frontend/. "$BUILD/site/"
cat > "$BUILD/site/config.js" <<EOF
// Public settings for the website (not secrets). Written by scripts/update-aws.sh.
window.CIVICAI_CONFIG = { apiUrl: "$API_URL", region: "$REGION", userPoolId: "$POOL", clientId: "$CLIENT" };
EOF
aws s3 sync "$BUILD/site" "s3://$SITE_BUCKET" >/dev/null
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*" >/dev/null
rm -rf "$BUILD"

step "Done! Open $SITE_URL and press Ctrl+F5 (the cache clears in about a minute)."
echo "Admin: sign in on the Admin tab with the account you added to the Cognito 'admins' group."
