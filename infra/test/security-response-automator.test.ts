import { test, beforeEach, mock } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb';

process.env.EVENTS_TABLE = 'prism-d1-events';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handler } = require('../lib/lambda/security-response-automator');

const sent: unknown[] = [];
let existing = new Set<string>();

beforeEach(() => {
  sent.length = 0;
  existing = new Set();
  mock.restoreAll();
  mock.method(DynamoDBClient.prototype, 'send', async (cmd: unknown) => {
    sent.push(cmd);
    const input = (cmd as PutItemCommand).input;
    const key = `${input.Item!.pk.S}|${input.Item!.sk.S}`;
    if (input.ConditionExpression === 'attribute_not_exists(sk)' && existing.has(key)) {
      throw new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
    }
    existing.add(key);
    return {};
  });
  mock.method(console, 'log', () => {});
  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
});

function findingEvent(severity: string) {
  return {
    source: 'prism.d1.velocity',
    'detail-type': 'prism.d1.security.code_review',
    detail: {
      team_id: 'team-a',
      repo: 'org/repo',
      timestamp: '2026-12-01T00:00:00.000Z',
      metric: { name: 'security_finding', value: 1, unit: 'count' },
      security_agent_finding: {
        finding_id: 'gl-abc123',
        phase: 'code_review',
        severity,
        category: 'aws-access-token',
        exploit_validated: false,
        title: 'Committed secret detected',
      },
    },
  };
}

test('HIGH finding writes one idempotent penalty row and nothing else', async () => {
  await handler(findingEvent('high'));

  assert.equal(sent.length, 1);
  assert.ok(sent[0] instanceof PutItemCommand, 'only DynamoDB PutItem is sent');
  const input = (sent[0] as PutItemCommand).input;
  assert.equal(input.Item!.sk.S, 'penalty#2026-12-01T00:00:00.000Z#gl-abc123');
  assert.equal(input.ConditionExpression, 'attribute_not_exists(sk)');
});

test('a repeat delivery hits the condition, does not throw, and logs no second warn', async () => {
  await handler(findingEvent('HIGH'));
  const warn = mock.method(console, 'warn', () => {});
  await assert.doesNotReject(handler(findingEvent('HIGH')));
  assert.equal(sent.length, 2);
  assert.equal(warn.mock.callCount(), 0);
});

test('a failed write is rethrown so Lambda retries and then parks it in the DLQ', async () => {
  mock.method(DynamoDBClient.prototype, 'send', async () => {
    throw new Error('ProvisionedThroughputExceededException');
  });
  await assert.rejects(handler(findingEvent('CRITICAL')), /ProvisionedThroughput/);
});

test('LOW finding writes nothing', async () => {
  await handler(findingEvent('LOW'));
  assert.equal(sent.length, 0);
});

test('the handler has no EventBridge client (it must never re-publish)', () => {
  const src = readFileSync(path.join(__dirname, '../lib/lambda/security-response-automator.ts'), 'utf8');
  assert.doesNotMatch(src, /client-eventbridge|PutEvents/);
});
