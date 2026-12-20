#!/usr/bin/env bash
# Both emulators run the same AWS CLI requests and assertions, with fake
# credentials and no mounted Docker socket. Failure on either fails the suite.
set -euo pipefail
case "${1:-both}" in
  both)
    result=0
    for target in sockerless-cloud floci; do
      bash "$0" "$target" || result=1
    done
    exit "$result"
    ;;
  sockerless-cloud) image=ghcr.io/e6qu/sockerless-simulator-aws:v3.11.0@sha256:3cc9003dd3d15c3352a597bbeaae63d2e4abb68151b893530a7ab460d4b17882 ;;
  floci) image=floci/floci:2.7.0@sha256:a1e100040c3930a17ac3cf475a26688bd9c11b87ddfed37a3064259312338687 ;;
  *) echo 'expected sockerless-cloud, floci or both' >&2; exit 2 ;;
esac
echo "AWS sandbox scaling contract on $image"
container=$(docker run --rm -d -e SIM_RUNTIME=process -p 127.0.0.1::4566 "$image")
scratch=$(mktemp -d)
trap 'docker stop "$container" >/dev/null; rm -f "$scratch/fleet.json"; rmdir "$scratch"' EXIT
address=$(docker port "$container" 4566/tcp)
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export NO_PROXY=127.0.0.1 no_proxy=127.0.0.1
export AWS_ENDPOINT_URL="http://$address" AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true AWS_MAX_ATTEMPTS=1 AWS_PAGER=
unset AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE AWS_IGNORE_CONFIGURED_ENDPOINT_URLS AWS_ENDPOINT_URL_ECS AWS_ENDPOINT_URL_APPLICATION_AUTO_SCALING AWS_ENDPOINT_URL_AUTO_SCALING
for attempt in {1..30}; do
  if aws ecs list-clusters --cli-connect-timeout 2 --cli-read-timeout 3 >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 30 ]]; then docker logs --tail 20 "$container"; exit 1; fi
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
  --query 'ScalableTargets[0].[MinCapacity,MaxCapacity]' --output text | grep -x $'1\t5'
aws application-autoscaling describe-scaling-policies --service-namespace ecs --resource-id service/sandbox/worker \
  --query 'sort(ScalingPolicies[].PolicyName)' --output text | grep -x $'fwa-CPU\tfwa-Memory'

aws autoscaling create-launch-configuration --launch-configuration-name test-worker --image-id ami-0123456789abcdef0 --instance-type t3.small
aws autoscaling create-auto-scaling-group --auto-scaling-group-name machines --launch-configuration-name test-worker \
  --availability-zones us-east-1a --min-size 0 --max-size 1 --desired-capacity 0
echo '{"kind":"ec2","name":"machines","region":"us-east-1","min":1,"max":4}' > "$scratch/fleet.json"
node scripts/scale-sandboxes.ts "$scratch/fleet.json" --apply
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names machines --query 'AutoScalingGroups[0].[MinSize,MaxSize]' --output text | grep -x $'1\t4'
aws autoscaling describe-policies --auto-scaling-group-name machines --query 'ScalingPolicies[0].PolicyName' --output text | grep -x fwa-CPU
