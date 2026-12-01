import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb';

const dynamoClient = new DynamoDBClient({});

const EVENTS_TABLE = process.env.EVENTS_TABLE!;
const GUARDRAIL_ID = process.env.GUARDRAIL_ID ?? '';

interface SecurityFindingEvent {
  source: string;
  'detail-type': string;
  detail: {
    team_id: string;
    repo: string;
    timestamp: string;
    security_agent_finding?: {
      finding_id: string;
      phase: string;
      severity: string;
      category: string;
      exploit_validated: boolean;
      title: string;
    };
  };
}

/**
 * Auto-responds to critical/high Security Agent findings.
 * Actions:
 * 1. Write "security penalty" to events table for eval gate consumption
 *    (idempotent: one row per finding, a redelivery is a no-op)
 * 2. Log one line per finding: a warn (ACTION REQUIRED) only when the penalty
 *    is new, an info line for a redelivery, an error if the write failed
 *    (the error is rethrown: one Lambda retry, then the automator DLQ)
 *
 * This function must never publish to the event bus. Its trigger rule matches
 * prism.d1.security.code_review / .pen_test on prism-d1-metrics, so any event
 * it re-published with that shape re-triggered it forever (the 2026 loop).
 * The SecurityCriticalFinding alarm metric is emitted by the metrics
 * processor from the original finding event.
 */
export async function handler(event: SecurityFindingEvent): Promise<void> {
  const detail = event.detail;
  const finding = detail.security_agent_finding;

  if (!finding) {
    console.log('No security_agent_finding in event, skipping');
    return;
  }

  const severity = finding.severity.toUpperCase();
  if (severity !== 'CRITICAL' && severity !== 'HIGH') {
    console.log(`Finding severity ${severity} does not require automated response`);
    return;
  }

  // 1. Write security penalty record for eval gate consumption.
  // One row per finding: sk carries the finding id (several findings from one
  // scan share a timestamp) and the condition makes redeliveries no-ops.
  const ttl = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60; // 30 days
  try {
    await dynamoClient.send(
      new PutItemCommand({
        TableName: EVENTS_TABLE,
        Item: {
          pk: { S: `${detail.team_id}#${detail.repo}` },
          sk: { S: `penalty#${detail.timestamp}#${finding.finding_id}` },
          detail_type: { S: 'prism.d1.security.penalty' },
          finding_id: { S: finding.finding_id },
          data: {
            S: JSON.stringify({
              team_id: detail.team_id,
              repo: detail.repo,
              finding_id: finding.finding_id,
              severity,
              category: finding.category,
              exploit_validated: finding.exploit_validated,
              title: finding.title,
              phase: finding.phase,
            }),
          },
          ttl: { N: ttl.toString() },
        },
        ConditionExpression: 'attribute_not_exists(sk)',
      }),
    );
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      console.info(`Security penalty already recorded for finding ${finding.finding_id}, skipping`);
      return;
    }
    // Rethrow so Lambda retries once (the write is idempotent) and then
    // parks the event in the automator DLQ instead of losing the penalty.
    console.error(`Failed to write security penalty for finding ${finding.finding_id}:`, err);
    throw err;
  }

  // 2. Log once, only for a newly recorded finding
  console.warn(
    `ACTION REQUIRED: ${severity} security finding in ${detail.repo}: ${finding.title} (${finding.finding_id}). ` +
      `Phase: ${finding.phase}. Exploit validated: ${finding.exploit_validated}. ` +
      `Category: ${finding.category}. Guardrail ID: ${GUARDRAIL_ID || 'not configured'}.`,
  );
}
