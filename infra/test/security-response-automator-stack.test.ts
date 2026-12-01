import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { MetricsPipelineStack } from '../lib/metrics-pipeline-stack';

// Skip asset bundling (esbuild/Docker): these tests only read the template.
const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
const stack = new MetricsPipelineStack(app, 'TestPipeline', {
  env: { account: '111122223333', region: 'us-west-2' },
});
const template = Template.fromStack(stack);

const AUTOMATOR = 'prism-d1-security-response-automator';

function automatorLogicalId(): string {
  const fns = template.findResources('AWS::Lambda::Function', {
    Properties: { FunctionName: AUTOMATOR },
  });
  const ids = Object.keys(fns);
  assert.equal(ids.length, 1);
  return ids[0];
}

function automatorRoleLogicalId(): string {
  const fn = template.toJSON().Resources[automatorLogicalId()];
  return fn.Properties.Role['Fn::GetAtt'][0];
}

test('automator role has no events:PutEvents', () => {
  const roleId = automatorRoleLogicalId();
  const policies = template.findResources('AWS::IAM::Policy');
  const actions: string[] = [];
  for (const p of Object.values(policies)) {
    const roles = (p.Properties.Roles ?? []).map((r: { Ref?: string }) => r.Ref);
    if (!roles.includes(roleId)) continue;
    for (const s of p.Properties.PolicyDocument.Statement) {
      actions.push(...[s.Action].flat());
    }
  }
  assert.ok(actions.length > 0, 'automator role has a policy');
  assert.ok(!actions.some((a) => a === 'events:PutEvents' || a === 'events:*'), `actions: ${actions}`);
});

test('automator env has no EVENT_BUS_NAME', () => {
  const fn = template.toJSON().Resources[automatorLogicalId()];
  assert.equal(fn.Properties.Environment.Variables.EVENT_BUS_NAME, undefined);
});

test('automator rule filters on severity and excludes the old re-published shape', () => {
  template.hasResourceProperties('AWS::Events::Rule', {
    Name: 'prism-d1-security-finding-to-automator',
    EventPattern: {
      source: ['prism.d1.velocity'],
      'detail-type': ['prism.d1.security.code_review', 'prism.d1.security.pen_test'],
      detail: {
        security_agent_finding: {
          severity: [{ 'equals-ignore-case': 'HIGH' }, { 'equals-ignore-case': 'CRITICAL' }],
        },
        metric: {
          name: [{ 'anything-but': ['SecurityCriticalFindingCount'] }, { exists: false }],
        },
      },
    },
  });
});

test('automator rule target has a retry policy and a DLQ', () => {
  template.hasResourceProperties('AWS::Events::Rule', {
    Name: 'prism-d1-security-finding-to-automator',
    Targets: [
      Match.objectLike({
        RetryPolicy: { MaximumRetryAttempts: 1, MaximumEventAgeInSeconds: 3600 },
        DeadLetterConfig: { Arn: Match.anyValue() },
      }),
    ],
  });
  template.hasResourceProperties('AWS::SQS::Queue', {
    QueueName: 'prism-d1-security-response-automator-dlq',
    KmsMasterKeyId: Match.anyValue(),
    MessageRetentionPeriod: 14 * 24 * 3600,
  });
});

test('automator has reserved concurrency and a bounded async invoke config', () => {
  template.hasResourceProperties('AWS::Lambda::Function', {
    FunctionName: AUTOMATOR,
    ReservedConcurrentExecutions: 10,
  });
  template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
    FunctionName: { Ref: automatorLogicalId() },
    MaximumRetryAttempts: 1,
    MaximumEventAgeInSeconds: 3600,
    DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
  });
});
