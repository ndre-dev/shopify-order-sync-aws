import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { METRIC_DIMENSIONS, METRIC_NAMESPACE } from '../src/lib/metrics';

export interface OrderSyncStackProps extends StackProps {
  /** Optional email for the dead-letter-queue alarm. You confirm the subscription by email. */
  alertEmail?: string;
  /** Shopify Admin API version for the reconcile job. */
  shopifyApiVersion?: string;
}

export class OrderSyncStack extends Stack {
  constructor(scope: Construct, id: string, props: OrderSyncStackProps = {}) {
    super(scope, id, props);

    // Placeholder values. Set the real ones with `aws secretsmanager put-secret-value` (see README).
    // CloudFormation only rewrites the secret if this template value changes, so redeploys keep
    // your values. Never edit the placeholder or the description for that reason. The webhook
    // rejects every request while webhookSecret is still "set-me".
    const secret = new secretsmanager.Secret(this, 'ShopifySecret', {
      description: 'Shopify webhook secret, Admin API token and shop domain (JSON)',
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({ webhookSecret: 'set-me', adminToken: 'set-me', shopDomain: 'set-me.myshopify.com' }),
      ),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const table = new dynamodb.TableV2(this, 'Orders', {
      partitionKey: { name: 'shop', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'orderId', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const deadLetterQueue = new sqs.Queue(this, 'OrdersDeadLetterQueue', {
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
    });

    const workerTimeout = Duration.seconds(30);
    const queue = new sqs.Queue(this, 'OrdersQueue', {
      // AWS recommends at least six times the consumer's timeout.
      visibilityTimeout: Duration.seconds(workerTimeout.toSeconds() * 6),
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: 3 },
      enforceSSL: true,
    });

    const reportsBucket = new s3.Bucket(this, 'Reports', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const makeFunction = (name: string, file: string, extra: Partial<NodejsFunctionProps>) =>
      new NodejsFunction(this, name, {
        entry: path.join(__dirname, '..', 'src', 'handlers', file),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.seconds(10),
        logGroup: new logs.LogGroup(this, `${name}Logs`, {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
        bundling: { minify: true, sourceMap: true, target: 'node22' },
        ...extra,
        environment: { NODE_OPTIONS: '--enable-source-maps', ...extra.environment },
      });

    // 1. Webhook receiver: verify the signature, queue, answer 200.
    // More memory means more CPU, which roughly halves cold starts. Shopify expects a fast 2xx.
    const webhookFn = makeFunction('WebhookFunction', 'webhook.ts', {
      memorySize: 1024,
      environment: { SECRET_ARN: secret.secretArn, QUEUE_URL: queue.queueUrl },
    });
    secret.grantRead(webhookFn);
    queue.grantSendMessages(webhookFn);

    // 2. Worker: queue to DynamoDB, with partial batch failures.
    const workerFn = makeFunction('WorkerFunction', 'worker.ts', {
      timeout: workerTimeout,
      environment: { TABLE_NAME: table.tableName },
    });
    table.grantWriteData(workerFn);
    // maxConcurrency caps the worker at 2 parallel runs. New accounts can have a limit of
    // 10 concurrent Lambdas in total, and the webhook receiver must never be starved.
    workerFn.addEventSource(
      new SqsEventSource(queue, { batchSize: 10, reportBatchItemFailures: true, maxConcurrency: 2 }),
    );

    // 3. Nightly reconcile: Admin API to DynamoDB, CSV report to S3.
    const reconcileFn = makeFunction('ReconcileFunction', 'reconcile.ts', {
      timeout: Duration.minutes(5),
      memorySize: 512,
      environment: {
        SECRET_ARN: secret.secretArn,
        TABLE_NAME: table.tableName,
        BUCKET_NAME: reportsBucket.bucketName,
        SHOPIFY_API_VERSION: props.shopifyApiVersion ?? '2026-10',
        // 48 hours for a job that runs every 24: one failed or late night still gets covered.
        LOOKBACK_HOURS: '48',
      },
    });
    secret.grantRead(reconcileFn);
    table.grantWriteData(reconcileFn);
    reportsBucket.grantPut(reconcileFn);

    new events.Rule(this, 'NightlyReconcile', {
      description: 'Runs the order reconcile at 02:00 UTC',
      schedule: events.Schedule.cron({ minute: '0', hour: '2' }),
      targets: [new targets.LambdaFunction(reconcileFn, { retryAttempts: 2 })],
    });

    // Public HTTPS endpoint for Shopify, with throttling so nobody can run up the bill.
    const api = new apigw.HttpApi(this, 'WebhookApi', { description: 'Shopify order webhooks' });
    api.addRoutes({
      path: '/webhooks/orders',
      methods: [apigw.HttpMethod.POST],
      integration: new HttpLambdaIntegration('WebhookIntegration', webhookFn),
    });
    const stage = api.defaultStage?.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 50, throttlingRateLimit: 20 };

    // Alarms. All of them notify the same SNS topic.
    const alerts = new sns.Topic(this, 'Alerts');
    if (props.alertEmail) alerts.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const notify = new cwActions.SnsAction(alerts);
    const customMetric = (metricName: string, period: Duration) =>
      new cloudwatch.Metric({
        namespace: METRIC_NAMESPACE,
        metricName,
        dimensionsMap: { ...METRIC_DIMENSIONS },
        statistic: 'Sum',
        period,
      });
    const alarm = (id: string, description: string, metric: cloudwatch.IMetric, threshold = 0) => {
      const created = new cloudwatch.Alarm(this, id, {
        alarmName: `${this.stackName}-${id}`,
        alarmDescription: description,
        metric,
        threshold,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      created.addAlarmAction(notify);
      return created;
    };

    alarm(
      'DeadLetterQueueNotEmpty',
      'An order failed processing three times and is in the dead-letter queue',
      deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1), statistic: 'Maximum' }),
    );
    alarm(
      'WebhooksMissingOrders',
      'The nightly reconcile found orders that the webhooks never delivered',
      customMetric('MissedOrders', Duration.hours(1)),
    );
    alarm(
      'ReconcileFailing',
      'The reconcile job failed, so missed orders would go unnoticed',
      reconcileFn.metricErrors({ period: Duration.hours(1), statistic: 'Sum' }),
    );
    alarm(
      'WorkerFallingBehind',
      'The oldest queued order has waited more than 5 minutes',
      queue.metricApproximateAgeOfOldestMessage({ period: Duration.minutes(5), statistic: 'Maximum' }),
      300,
    );

    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', { dashboardName: 'ShopifyOrderSync' });
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Orders synced vs repeat deliveries (5 min)',
        left: [customMetric('OrdersSynced', Duration.minutes(5)), customMetric('StaleDeliveries', Duration.minutes(5))],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: 'Webhook endpoint: requests, 4xx, 5xx',
        left: [
          new cloudwatch.Metric({
            namespace: 'AWS/ApiGateway',
            metricName: 'Count',
            dimensionsMap: { ApiId: api.apiId },
            statistic: 'Sum',
          }),
          new cloudwatch.Metric({
            namespace: 'AWS/ApiGateway',
            metricName: '4xx',
            dimensionsMap: { ApiId: api.apiId },
            statistic: 'Sum',
          }),
          new cloudwatch.Metric({
            namespace: 'AWS/ApiGateway',
            metricName: '5xx',
            dimensionsMap: { ApiId: api.apiId },
            statistic: 'Sum',
          }),
        ],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: 'Queue: depth and oldest message age (s)',
        left: [queue.metricApproximateNumberOfMessagesVisible({ statistic: 'Maximum' })],
        right: [queue.metricApproximateAgeOfOldestMessage({ statistic: 'Maximum' })],
        width: 12,
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda errors',
        left: [webhookFn.metricErrors(), workerFn.metricErrors(), reconcileFn.metricErrors()],
        width: 12,
      }),
      new cloudwatch.SingleValueWidget({
        title: 'Missed orders recovered / messages in the dead-letter queue (selected time range)',
        setPeriodToTimeRange: true,
        metrics: [
          customMetric('MissedOrders', Duration.hours(1)),
          deadLetterQueue.metricApproximateNumberOfMessagesVisible({ statistic: 'Maximum' }),
        ],
        width: 24,
      }),
    );

    new CfnOutput(this, 'WebhookUrl', { value: `${api.apiEndpoint}/webhooks/orders` });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'ReportsBucketName', { value: reportsBucket.bucketName });
    new CfnOutput(this, 'SecretName', { value: secret.secretName });
    new CfnOutput(this, 'ReconcileFunctionName', { value: reconcileFn.functionName });
    new CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
    new CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
  }
}
