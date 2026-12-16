import { App } from 'aws-cdk-lib';
import { GitHubOidcStack } from '../lib/github-oidc-stack';
import { OrderSyncStack } from '../lib/order-sync-stack';

const app = new App();
// Region is fixed. The account comes from the --profile you deploy with (npm run deploy uses "ndre").
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'eu-north-1' };

new OrderSyncStack(app, 'ShopifyOrderSync', {
  description: 'Shopify order webhooks to DynamoDB via API Gateway, Lambda and SQS',
  env,
  alertEmail: app.node.tryGetContext('alertEmail'),
  shopifyApiVersion: app.node.tryGetContext('shopifyApiVersion'),
});

new GitHubOidcStack(app, 'ShopifyOrderSyncGitHubOidc', {
  description: 'GitHub Actions OIDC deploy role for shopify-order-sync-aws',
  env,
  repository: 'ndre-dev/shopify-order-sync-aws',
  // From: gh api repos/OWNER/REPO/actions/oidc/customization/sub
  immutableIds: { owner: 64029249, repository: 1499140544 },
  branch: 'main',
});
