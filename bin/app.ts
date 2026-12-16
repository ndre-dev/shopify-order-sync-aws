import { App } from 'aws-cdk-lib';
import { OrderSyncStack } from '../lib/order-sync-stack';

const app = new App();

new OrderSyncStack(app, 'ShopifyOrderSync', {
  description: 'Shopify order webhooks to DynamoDB via API Gateway, Lambda and SQS',
  // Region is fixed. The account comes from the --profile you deploy with (npm run deploy uses "ndre").
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'eu-north-1' },
  alertEmail: app.node.tryGetContext('alertEmail'),
  shopifyApiVersion: app.node.tryGetContext('shopifyApiVersion'),
});
