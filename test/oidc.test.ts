import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { GitHubOidcStack } from '../lib/github-oidc-stack';

const template = Template.fromStack(
  new GitHubOidcStack(new App(), 'Oidc', {
    env: { account: '111111111111', region: 'eu-north-1' },
    repository: 'owner/repo',
    branch: 'main',
  }),
);

describe('GitHubOidcStack', () => {
  it('trusts only the main branch of one repository', () => {
    const roles = Object.values(template.findResources('AWS::IAM::Role'));
    expect(roles).toHaveLength(1);
    const condition = roles[0].Properties.AssumeRolePolicyDocument.Statement[0].Condition;
    expect(condition).toEqual({
      StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': 'repo:owner/repo:ref:refs/heads/main',
      },
    });
  });

  it('can only assume the CDK bootstrap roles', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const statements = policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    expect(statements).toEqual([
      expect.objectContaining({
        Action: 'sts:AssumeRole',
        Resource: 'arn:aws:iam::111111111111:role/cdk-hnb659fds-*-111111111111-eu-north-1',
      }),
    ]);
  });
});

describe('GitHubOidcStack with immutable IDs', () => {
  it('pins the owner and repository IDs in the subject', () => {
    const immutable = Template.fromStack(
      new GitHubOidcStack(new App(), 'OidcImmutable', {
        env: { account: '111111111111', region: 'eu-north-1' },
        repository: 'owner/repo',
        immutableIds: { owner: 1, repository: 2 },
        branch: 'main',
      }),
    );
    const role = Object.values(immutable.findResources('AWS::IAM::Role'))[0];
    expect(role.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals).toMatchObject({
      'token.actions.githubusercontent.com:sub': 'repo:owner@1/repo@2:ref:refs/heads/main',
    });
  });
});
