import { CfnOutput, CfnParameter, DefaultStackSynthesizer, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** Same immutable subject as the dusk-indexer image publisher: workflows on main only. */
export const DUSK_INDEXER_MAIN_SUBJECT = 'repo:omnipair@205608207/dusk-indexer@1335315149:ref:refs/heads/main';
export const SERVICES_STACK = 'DuskServicesSingapore';

/**
 * A separate stack, so rolling it out creates new IAM resources without
 * updating any deployed stack. Its role can prepare API image change sets for
 * the service stack. It cannot execute, update or delete a stack, pass a role
 * or touch ECS, so a human still executes every production change.
 */
export class ReleaseAccessStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const repositoryName = new CfnParameter(this, 'ApiRepositoryName', {
      type: 'String', allowedPattern: '^[a-z0-9][a-z0-9._/-]*$',
      description: 'DuskRegistry apiRepository output without the registry host; the role reads only this repository\'s image metadata',
    });
    const provider = iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, 'GitHub',
      `arn:aws:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`);
    const role = new iam.Role(this, 'ApiReleasePreparer', {
      assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': DUSK_INDEXER_MAIN_SUBJECT,
        },
      }),
      maxSessionDuration: Duration.hours(1),
      description: 'GitHub main: prepare API image change sets for DuskServicesSingapore; never execute them',
    });
    const stackArn = (name: string) => `arn:aws:cloudformation:${this.region}:${this.account}:stack/${name}/*`;
    const bucket = `cdk-${DefaultStackSynthesizer.DEFAULT_QUALIFIER}-assets-${this.account}-${this.region}`;
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadReleaseStacks',
      actions: ['cloudformation:DescribeStacks'],
      resources: [stackArn(SERVICES_STACK), stackArn('DuskRegistry'), stackArn('CDKToolkit')],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadLiveServiceTemplate',
      actions: ['cloudformation:GetTemplate', 'cloudformation:DescribeChangeSet'],
      resources: [stackArn(SERVICES_STACK)],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'PrepareApiReleaseChangeSets',
      actions: ['cloudformation:CreateChangeSet'],
      resources: [stackArn(SERVICES_STACK)],
      conditions: {
        StringLike: {
          'cloudformation:ChangeSetName': 'api-release-*',
          'cloudformation:TemplateUrl': [
            `https://${bucket}.s3.${this.region}.amazonaws.com/api-release/*`,
            `https://${bucket}.s3.amazonaws.com/api-release/*`,
          ],
        },
      },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'DiscardRejectedApiReleaseChangeSets',
      actions: ['cloudformation:DeleteChangeSet'],
      resources: [stackArn(SERVICES_STACK)],
      conditions: { StringLike: { 'cloudformation:ChangeSetName': 'api-release-*' } },
    }));
    // CloudFormation reads the template URL with the caller's credentials.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'StageApiReleaseTemplates',
      actions: ['s3:PutObject', 's3:GetObject'],
      resources: [`arn:aws:s3:::${bucket}/api-release/*`],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'FindPublishedApiImages',
      actions: ['ecr:DescribeImages'],
      resources: [`arn:aws:ecr:${this.region}:${this.account}:repository/${repositoryName.valueAsString}`],
    }));
    // Retained SSM parameter keys resolve again when a change set is created.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ResolveRetainedStackParameters',
      actions: ['ssm:GetParameters'],
      resources: [
        `arn:aws:ssm:${this.region}::parameter/aws/service/ecs/optimized-ami/amazon-linux-2023/*`,
        `arn:aws:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/${DefaultStackSynthesizer.DEFAULT_QUALIFIER}/version`,
      ],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'NeverDeploy',
      effect: iam.Effect.DENY,
      actions: [
        'cloudformation:ExecuteChangeSet', 'cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:DeleteStack',
        'cloudformation:CancelUpdateStack', 'cloudformation:ContinueUpdateRollback', 'cloudformation:RollbackStack',
        'cloudformation:SetStackPolicy', 'cloudformation:UpdateTerminationProtection',
        'iam:PassRole', 'ecs:UpdateService', 'ecs:RunTask', 'ecs:StartTask', 'ecs:RegisterTaskDefinition', 'kms:Sign',
      ],
      resources: ['*'],
    }));
    new CfnOutput(this, 'ApiReleasePreparerRoleArn', { value: role.roleArn });
  }
}
