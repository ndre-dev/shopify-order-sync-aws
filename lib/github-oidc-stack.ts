import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export interface GitHubOidcStackProps extends StackProps {
  /** owner/name of the GitHub repository allowed to deploy. */
  repository: string;
  /**
   * Numeric owner and repository IDs. GitHub's immutable subject format includes them
   * (repo:owner@ownerId/name@repoId:...), so a renamed or recreated repo cannot take over the role.
   * Leave out to match the older name-only format.
   */
  immutableIds?: { owner: number; repository: number };
  /** Only this branch can assume the role. */
  branch: string;
}

/**
 * Lets GitHub Actions deploy without stored AWS keys. GitHub signs a short-lived token,
 * AWS checks it, and the workflow gets temporary credentials for this role only.
 * Kept in its own stack so a bad deploy of the app stack cannot lock CI out.
 */
export class GitHubOidcStack extends Stack {
  constructor(scope: Construct, id: string, props: GitHubOidcStackProps) {
    super(scope, id, props);

    const provider = new iam.CfnOIDCProvider(this, 'GitHubProvider', {
      url: 'https://token.actions.githubusercontent.com',
      clientIdList: ['sts.amazonaws.com'],
    });

    const [owner, name] = props.repository.split('/');
    const subjectRepo = props.immutableIds
      ? `${owner}@${props.immutableIds.owner}/${name}@${props.immutableIds.repository}`
      : props.repository;

    const role = new iam.Role(this, 'DeployRole', {
      description: `GitHub Actions deploys for ${props.repository} (${props.branch} only)`,
      assumedBy: new iam.WebIdentityPrincipal(provider.attrArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': `repo:${subjectRepo}:ref:refs/heads/${props.branch}`,
        },
      }),
    });

    // The role can do nothing itself except assume the CDK bootstrap roles, which do the deploy.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [`arn:aws:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`],
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', { value: role.roleArn });
  }
}
