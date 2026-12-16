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
    // CloudFormation only rewrites the secret if this template value changes, so redeploys keep your values.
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
    const webhookFn = makeFunction('WebhookFunction', 'webhook.ts', {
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
    workerFn.addEventSource(new SqsEventSource(queue, { batchSize: 10, reportBatchItemFailures: true }));

    // 3. Nightly reconcile: Admin API to DynamoDB, CSV report to S3.
    const reconcileFn = makeFunction('ReconcileFunction', 'reconcile.ts', {
      timeout: Duration.minutes(5),
      memorySize: 512,
      environment: {
        SECRET_ARN: secret.secretArn,
        TABLE_NAME: table.tableName,
        BUCKET_NAME: reportsBucket.bucketName,
        SHOPIFY_API_VERSION: props.shopifyApiVersion ?? '2026-01',
        LOOKBACK_HOURS: '24',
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

    // Alarm: anything in the dead-letter queue means an order failed three times.
    const alerts = new sns.Topic(this, 'Alerts');
    if (props.alertEmail) alerts.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const dlqAlarm = new cloudwatch.Alarm(this, 'DeadLetterQueueNotEmpty', {
      alarmDescription: 'An order failed processing three times and is in the dead-letter queue',
      metric: deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dlqAlarm.addAlarmAction(new cwActions.SnsAction(alerts));

    new CfnOutput(this, 'WebhookUrl', { value: `${api.apiEndpoint}/webhooks/orders` });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'ReportsBucketName', { value: reportsBucket.bucketName });
    new CfnOutput(this, 'SecretName', { value: secret.secretName });
    new CfnOutput(this, 'ReconcileFunctionName', { value: reconcileFn.functionName });
    new CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
  }
}
