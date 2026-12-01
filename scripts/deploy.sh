#!/usr/bin/env bash
# OPTIONAL shortcut: builds the same setup as docs/AWS-SETUP-GUIDE.md automatically
# using CloudFormation (Infrastructure as Code). Run in AWS CloudShell:
#
#   git clone https://github.com/harmilan141/CivicAI.git && cd CivicAI && bash scripts/deploy.sh
#
# Settings you can export first: STACK_NAME (default civicai), ADMIN_EMAIL.
set -euo pipefail
cd "$(dirname "$0")/.."

STACK_NAME="${STACK_NAME:-civicai}"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-south-1}}"
export AWS_DEFAULT_REGION="$REGION"
step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
step "Account $ACCOUNT_ID | region $REGION | stack $STACK_NAME"

ARTIFACTS="civicai-artifacts-${ACCOUNT_ID}-${REGION}"
if ! aws s3api head-bucket --bucket "$ARTIFACTS" 2>/dev/null; then
  step "Creating private bucket for the Lambda code package"
  if [ "$REGION" = us-east-1 ]; then aws s3api create-bucket --bucket "$ARTIFACTS" >/dev/null
  else aws s3api create-bucket --bucket "$ARTIFACTS" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null; fi
  aws s3api put-public-access-block --bucket "$ARTIFACTS" --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
fi

step "Packaging and deploying (first time ~5-10 minutes)"
aws cloudformation package --template-file infra/template.yaml --s3-bucket "$ARTIFACTS" \
  --output-template-file /tmp/civicai-packaged.yaml >/dev/null
aws cloudformation deploy --template-file /tmp/civicai-packaged.yaml --stack-name "$STACK_NAME" \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset

out() { aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
          --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
API_URL="$(out ApiUrl)"; POOL="$(out UserPoolId)"; CLIENT="$(out WebClientId)"
SITE_BUCKET="$(out WebsiteBucket)"; SITE_URL="$(out WebsiteUrl)"

step "Admin account"
[ -n "${ADMIN_EMAIL:-}" ] || read -rp "Admin email: " ADMIN_EMAIL
if aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$ADMIN_EMAIL" >/dev/null 2>&1; then
  echo "Admin already exists; password unchanged."
else
  echo "Password: 8+ characters with uppercase, lowercase, a number and a symbol."
  read -rsp "Admin password: " ADMIN_PASSWORD; echo
  aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$ADMIN_EMAIL" --message-action SUPPRESS \
    --user-attributes Name=email,Value="$ADMIN_EMAIL" Name=email_verified,Value=true Name=name,Value=Administrator >/dev/null
  aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$ADMIN_EMAIL" \
    --password "$ADMIN_PASSWORD" --permanent
  unset ADMIN_PASSWORD
fi
aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL" --username "$ADMIN_EMAIL" --group-name admins

step "Uploading website"
BUILD="$(mktemp -d)"
cp -r frontend/. "$BUILD/"
cat > "$BUILD/config.js" <<EOF
window.CIVICAI_CONFIG = { apiUrl: "$API_URL", region: "$REGION", userPoolId: "$POOL", clientId: "$CLIENT" };
EOF
aws s3 sync "$BUILD" "s3://$SITE_BUCKET" --delete >/dev/null
rm -rf "$BUILD"

step "Done! Open: $SITE_URL   (a new CloudFront link can take a few minutes)"
