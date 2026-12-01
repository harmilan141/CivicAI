#!/usr/bin/env bash
# Deletes everything scripts/deploy.sh created, so nothing can cost money any more.
# All reports, photos and accounts are permanently deleted.
set -euo pipefail
STACK_NAME="${STACK_NAME:-civicai}"
export AWS_DEFAULT_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-south-1}}"

read -rp "Type DELETE to permanently remove the '$STACK_NAME' stack and all its data: " answer
[ "$answer" = DELETE ] || { echo "Cancelled."; exit 1; }

for key in WebsiteBucket PhotoBucketName; do
  bucket="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
            --query "Stacks[0].Outputs[?OutputKey=='$key'].OutputValue" --output text)"
  [ -n "$bucket" ] && [ "$bucket" != None ] && aws s3 rm "s3://$bucket" --recursive >/dev/null && echo "Emptied $bucket"
done
aws cloudformation delete-stack --stack-name "$STACK_NAME"
echo "Deleting... (CloudFront takes ~5-15 minutes)"
aws cloudformation wait stack-delete-complete --stack-name "$STACK_NAME"
echo "All CivicAI resources are deleted."
