#!/usr/bin/env bash
# Disposable local control plane. No host files, cloud credentials or Docker
# socket are passed to it. Supply the Floci image to exercise the other API.
set -euo pipefail
image=${1:-ghcr.io/e6qu/sockerless-simulator-aws:v3.11.0}
container=$(docker run --rm -d -e SIM_RUNTIME=process -p 127.0.0.1::4566 "$image")
scratch=$(mktemp -d)
trap 'docker stop "$container" >/dev/null; rm -f "$scratch/fleet.json"; rmdir "$scratch"' EXIT
address=$(docker port "$container" 4566/tcp)
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export AWS_ENDPOINT_URL="http://$address" AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true AWS_MAX_ATTEMPTS=1 AWS_PAGER=
unset AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE AWS_IGNORE_CONFIGURED_ENDPOINT_URLS AWS_ENDPOINT_URL_ECS AWS_ENDPOINT_URL_APPLICATION_AUTO_SCALING AWS_ENDPOINT_URL_AUTO_SCALING
for _ in {1..60}; do
  if curl -s -o /dev/null --max-time 1 "$AWS_ENDPOINT_URL/"; then break; fi
  sleep 1
done
aws ecs create-cluster --cluster-name sandbox >/dev/null
aws ecs register-task-definition --family worker --network-mode awsvpc --cpu 512 --memory 1024 --requires-compatibilities FARGATE \
  --container-definitions '[{"name":"worker","image":"fwa-test","essential":true}]' >/dev/null
aws ecs create-service --cluster sandbox --service-name worker --task-definition worker --desired-count 0 \
  --launch-type FARGATE --network-configuration 'awsvpcConfiguration={subnets=[subnet-abc12345]}' >/dev/null
echo '{"kind":"ecs","cluster":"sandbox","name":"worker","region":"us-east-1","min":1,"max":5}' > "$scratch/fleet.json"
node scripts/scale-sandboxes.ts "$scratch/fleet.json" --apply
aws application-autoscaling describe-scalable-targets --service-namespace ecs --resource-ids service/sandbox/worker \
  --query 'ScalableTargets[0].MaxCapacity' --output text | grep -x 5
aws application-autoscaling describe-scaling-policies --service-namespace ecs --resource-id service/sandbox/worker \
  --query 'length(ScalingPolicies)' --output text | grep -x 2

aws autoscaling create-launch-configuration --launch-configuration-name test-worker --image-id ami-0123456789abcdef0 --instance-type t3.small
aws autoscaling create-auto-scaling-group --auto-scaling-group-name machines --launch-configuration-name test-worker \
  --availability-zones us-east-1a --min-size 0 --max-size 1 --desired-capacity 0
echo '{"kind":"ec2","name":"machines","region":"us-east-1","min":1,"max":4}' > "$scratch/fleet.json"
node scripts/scale-sandboxes.ts "$scratch/fleet.json" --apply
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names machines --query 'AutoScalingGroups[0].MaxSize' --output text | grep -x 4
aws autoscaling describe-policies --auto-scaling-group-name machines --query 'ScalingPolicies[0].PolicyName' --output text | grep -x fwa-CPU
