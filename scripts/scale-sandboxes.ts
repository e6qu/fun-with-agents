// Configure autoscaling on an existing, dedicated worker service or VM group.
// A plan contains only argv arrays. Provider credentials stay in the local CLI.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

export function scalePlan(input: unknown): string[][] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('expected a fleet object');
  const spec = new Map(Object.entries(input));
  function take(key: string) {
    const value: unknown = spec.get(key);
    spec.delete(key);
    return value;
  }
  function field(key: string) {
    const value = take(key);
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/.test(value)) throw new Error('invalid ' + key);
    return value;
  }
  function replicas(key: string, lower: number) {
    const value = take(key);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < lower || value > 1000) throw new Error('invalid ' + key);
    return String(value);
  }
  const kind = field('kind');
  const name = field('name');
  const region = field('region');
  const min = replicas('min', kind === 'run' || kind === 'aca' ? 0 : 1);
  const max = replicas('max', Math.max(Number(min), 1));
  const result: string[][] = [];
  const aws = ['aws', '--region', region, '--no-cli-pager'];
  const tracking = (metric: string) => JSON.stringify({ TargetValue: 55, PredefinedMetricSpecification: { PredefinedMetricType: metric } });
  switch (kind) {
    case 'ecs': {
      const flags = ['--service-namespace', 'ecs', '--scalable-dimension', 'ecs:service:DesiredCount', '--resource-id', `service/${field('cluster')}/${name}`];
      result.push([...aws, 'application-autoscaling', 'register-scalable-target', ...flags, '--min-capacity', min, '--max-capacity', max]);
      for (const resource of ['CPU', 'Memory']) {
        result.push([...aws, 'application-autoscaling', 'put-scaling-policy', ...flags, '--policy-name', 'fwa-' + resource,
          '--policy-type', 'TargetTrackingScaling', '--target-tracking-scaling-policy-configuration', tracking('ECSServiceAverage' + resource + 'Utilization')]);
      }
      break;
    }
    case 'ec2': {
      const group = ['--auto-scaling-group-name', name];
      result.push([...aws, 'autoscaling', 'update-auto-scaling-group', ...group, '--min-size', min, '--max-size', max]);
      result.push([...aws, 'autoscaling', 'put-scaling-policy', ...group, '--policy-name', 'fwa-CPU', '--policy-type', 'TargetTrackingScaling',
        '--target-tracking-configuration', tracking('ASGAverageCPUUtilization')]);
      break;
    }
    case 'run':
      result.push(['gcloud', 'run', 'services', 'update', name, '--project', field('project'), '--region', region, '--quiet',
        '--min', min, '--max', max, '--concurrency', '1', '--timeout', '3600s', '--no-use-http2']);
      break;
    case 'gce':
      result.push(['gcloud', 'compute', 'instance-groups', 'managed', 'set-autoscaling', name, '--project', field('project'),
        '--region', region, '--min-num-replicas', min, '--max-num-replicas', max, '--target-cpu-utilization', '0.55', '--quiet']);
      break;
    case 'aca':
      result.push(['az', 'containerapp', 'update', '--name', name, '--resource-group', field('group'), '--subscription', field('subscription'),
        '--min-replicas', min, '--max-replicas', max, '--scale-rule-name', 'fwa-http', '--scale-rule-type', 'http',
        '--scale-rule-http-concurrency', '1', '--output', 'none']);
      break;
    case 'vmss': {
      const base = `/subscriptions/${field('subscription')}/resourceGroups/${field('group')}/providers`;
      const target = base + '/Microsoft.Compute/virtualMachineScaleSets/' + name;
      const rules = [true, false].map(up => ({
        metricTrigger: {
          metricName: 'Percentage CPU', metricResourceUri: target, timeGrain: 'PT1M', statistic: 'Average',
          timeWindow: up ? 'PT5M' : 'PT15M', timeAggregation: 'Average', operator: up ? 'GreaterThan' : 'LessThan', threshold: up ? 55 : 25,
        },
        scaleAction: { direction: up ? 'Increase' : 'Decrease', type: 'ChangeCount', value: '1', cooldown: 'PT5M' },
      }));
      const body = { location: region, properties: {
        enabled: true, targetResourceUri: target, targetResourceLocation: region,
        profiles: [{ name: 'workers', capacity: { minimum: min, maximum: max, default: min }, rules }],
      } };
      result.push(['az', 'rest', '--method', 'put', '--url',
        `https://management.azure.com${base}/Microsoft.Insights/autoscalesettings/fwa-${name}?api-version=2022-10-01`,
        '--body', JSON.stringify(body), '--output', 'none']);
      break;
    }
    default: throw new Error('unknown kind, choose ecs, ec2, run, gce, aca or vmss');
  }
  if (spec.size) throw new Error('unknown fleet fields ' + [...spec.keys()].join(', '));
  return result;
}

if (import.meta.main) {
  const [file, mode, ...extra] = process.argv.slice(2);
  if (!file || (mode !== undefined && mode !== '--apply') || extra.length) throw new Error('usage: node scripts/scale-sandboxes.ts fleet.json [--apply]');
  const plan = scalePlan(JSON.parse(readFileSync(file, 'utf8')));
  for (const command of plan) {
    console.log(JSON.stringify(command));
    if (mode === '--apply') execFileSync(command[0]!, command.slice(1), { stdio: ['ignore', 'inherit', 'inherit'], timeout: 600_000 });
  }
}
