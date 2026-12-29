import { CfnOutput, CfnParameter, DefaultStackSynthesizer, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { V2_API_RELEASE } from './api-release.js';

const SUBJECT_PREFIX = 'repo:omnipair@205608207/dusk-indexer@1335315149';
/** Same immutable subject as the dusk-indexer image publisher: workflows on main only. */
export const DUSK_INDEXER_MAIN_SUBJECT = `${SUBJECT_PREFIX}:ref:refs/heads/main`;
/** Jobs in the aws-production environment, whose deployment branch policy admits main only. */
export const DUSK_INDEXER_PRODUCTION_SUBJECT = `${SUBJECT_PREFIX}:environment:aws-production`;
// Preserve the original stack's template and role grants exactly.
const ORIGINAL_API_RELEASE = {
  stack: 'DuskServicesSingapore',
  templatePrefix: 'api-release',
  alarms: { unhealthyTargets: 'DuskApiReleaseUnhealthyTargets', serverErrors: 'DuskApiRelease5xx' },
} as const;

/**
 * A separate stack, so rolling it out creates new IAM resources and alarms
 * without updating any deployed stack.
 *
 * - The preparer (main) builds API image change sets and never executes them.
 * - The deployer (aws-production) may also execute api-release-* change sets
 *   on the service stack and watch the result. The workflow executes only a
 *   change set it has just proven rolls nothing but the API image tasks.
 *
 * Neither role can create, update or delete a stack directly, pass a role,
 * write to ECS or sign with KMS.
 */
export class ReleaseAccessStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { v2?: boolean }) {
    super(scope, id, props);
    const target = props.v2 ? V2_API_RELEASE : ORIGINAL_API_RELEASE;
    const repositoryName = new CfnParameter(this, 'ApiRepositoryName', {
      type: 'String', allowedPattern: '^[a-z0-9][a-z0-9._/-]*$',
      description: 'DuskRegistry apiRepository output without the registry host; the roles read only this repository\'s image metadata',
    });
    const clusterName = new CfnParameter(this, 'ServicesClusterName', {
      type: 'String', allowedPattern: '^[A-Za-z0-9_-]+$',
      description: `${target.stack} ClusterName output; the deployer reads only this cluster's services and tasks`,
    });
    const loadBalancer = new CfnParameter(this, 'ApiLoadBalancerFullName', {
      type: 'String', allowedPattern: '^app/[A-Za-z0-9-]+/[0-9a-f]+$',
      description: `Load balancer full name (app/<name>/<id>) of the ${target.stack} load balancer`,
    });
    const targetGroup = new CfnParameter(this, 'ApiTargetGroupFullName', {
      type: 'String', allowedPattern: '^targetgroup/[A-Za-z0-9-]+/[0-9a-f]+$',
      description: 'Target group full name (targetgroup/<name>/<id>) of the dusk-api target group',
    });

    // Release gates. Not wired to the outage topic: the deploy workflow watches
    // them and rolls back; the service stack's own alarms page people.
    const metric = (metricName: string, statistic: string) => new cloudwatch.Metric({
      namespace: 'AWS/ApplicationELB', metricName, statistic, period: Duration.minutes(1),
      dimensionsMap: { LoadBalancer: loadBalancer.valueAsString, TargetGroup: targetGroup.valueAsString },
    });
    new cloudwatch.Alarm(this, 'ApiReleaseUnhealthyTargets', {
      alarmName: target.alarms.unhealthyTargets,
      metric: metric('UnHealthyHostCount', 'Maximum'),
      threshold: 1, evaluationPeriods: 2, datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      alarmDescription: 'API release gate: a dusk-api target failed health checks for 2 minutes. Automatic releases refuse to start and roll back.',
    });
    // Measured before adding: 55 target 5xx in 14 days, at most 12 in one hour.
    new cloudwatch.Alarm(this, 'ApiRelease5xx', {
      alarmName: target.alarms.serverErrors,
      metric: metric('HTTPCode_Target_5XX_Count', 'Sum'),
      threshold: 10, evaluationPeriods: 2, datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'API release gate: dusk-api returned 10+ 5xx responses a minute for 2 minutes. Automatic releases refuse to start and roll back.',
    });

    const provider = iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, 'GitHub',
      `arn:aws:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`);
    const github = (subject: string) => new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
      StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com', 'token.actions.githubusercontent.com:sub': subject },
    });
    const stackArn = (name: string) => `arn:aws:cloudformation:${this.region}:${this.account}:stack/${name}/*`;
    const services = stackArn(target.stack);
    const bucket = `cdk-${DefaultStackSynthesizer.DEFAULT_QUALIFIER}-assets-${this.account}-${this.region}`;
    const apiReleaseName = { StringLike: { 'cloudformation:ChangeSetName': 'api-release-*' } };
    const prepare = () => [
      new iam.PolicyStatement({
        sid: 'ReadReleaseStacks',
        actions: ['cloudformation:DescribeStacks'],
        resources: [services, stackArn('DuskRegistry'), stackArn('CDKToolkit')],
      }),
      new iam.PolicyStatement({
        sid: 'ReadLiveServiceTemplate',
        actions: ['cloudformation:GetTemplate', 'cloudformation:DescribeChangeSet'],
        resources: [services],
      }),
      new iam.PolicyStatement({
        sid: 'PrepareApiReleaseChangeSets',
        actions: ['cloudformation:CreateChangeSet'],
        resources: [services],
        conditions: {
          StringLike: {
            ...apiReleaseName.StringLike,
            'cloudformation:TemplateUrl': [
              `https://${bucket}.s3.${this.region}.amazonaws.com/${target.templatePrefix}/*`,
              `https://${bucket}.s3.amazonaws.com/${target.templatePrefix}/*`,
            ],
          },
        },
      }),
      new iam.PolicyStatement({
        sid: 'DiscardRejectedApiReleaseChangeSets',
        actions: ['cloudformation:DeleteChangeSet'],
        resources: [services],
        conditions: apiReleaseName,
      }),
      // CloudFormation reads the template URL with the caller's credentials.
      new iam.PolicyStatement({
        sid: 'StageApiReleaseTemplates',
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [`arn:aws:s3:::${bucket}/${target.templatePrefix}/*`],
      }),
      new iam.PolicyStatement({
        sid: 'FindPublishedApiImages',
        actions: ['ecr:DescribeImages'],
        resources: [`arn:aws:ecr:${this.region}:${this.account}:repository/${repositoryName.valueAsString}`],
      }),
      // Retained SSM parameter keys resolve again when a change set is created.
      new iam.PolicyStatement({
        sid: 'ResolveRetainedStackParameters',
        actions: ['ssm:GetParameters'],
        resources: [
          `arn:aws:ssm:${this.region}::parameter/aws/service/ecs/optimized-ami/amazon-linux-2023/*`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/${DefaultStackSynthesizer.DEFAULT_QUALIFIER}/version`,
        ],
      }),
    ];
    const neverDeploy = [
      'cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:DeleteStack',
      'cloudformation:ContinueUpdateRollback', 'cloudformation:RollbackStack',
      'cloudformation:SetStackPolicy', 'cloudformation:UpdateTerminationProtection',
      'iam:PassRole', 'ecs:UpdateService', 'ecs:CreateService', 'ecs:DeleteService', 'ecs:RunTask', 'ecs:StartTask', 'ecs:StopTask',
      'ecs:RegisterTaskDefinition', 'kms:Sign',
    ];

    const preparer = new iam.Role(this, 'ApiReleasePreparer', {
      assumedBy: github(DUSK_INDEXER_MAIN_SUBJECT),
      maxSessionDuration: Duration.hours(1),
      description: `GitHub main: prepare API image change sets for ${target.stack}; never execute them`,
    });
    for (const statement of prepare()) preparer.addToPolicy(statement);
    preparer.addToPolicy(new iam.PolicyStatement({
      sid: 'NeverDeploy',
      effect: iam.Effect.DENY,
      actions: ['cloudformation:ExecuteChangeSet', 'cloudformation:CancelUpdateStack', ...neverDeploy],
      resources: ['*'],
    }));

    const deployer = new iam.Role(this, 'ApiReleaseDeployer', {
      assumedBy: github(DUSK_INDEXER_PRODUCTION_SUBJECT),
      // Release, 10 minutes of watching and a possible rollback.
      maxSessionDuration: Duration.hours(2),
      description: `GitHub aws-production: execute checked API image change sets on ${target.stack}, watch them, roll back`,
    });
    for (const statement of prepare()) deployer.addToPolicy(statement);
    const clusterArn = `arn:aws:ecs:${this.region}:${this.account}:cluster/${clusterName.valueAsString}`;
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'ExecuteCheckedApiReleases',
      actions: ['cloudformation:ExecuteChangeSet'],
      resources: [services],
      conditions: apiReleaseName,
    }));
    // Cancelling an update makes CloudFormation restore the previous version.
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'AbortFailingApiRelease',
      actions: ['cloudformation:CancelUpdateStack'],
      resources: [services],
    }));
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'WatchServiceStack',
      actions: ['cloudformation:ListChangeSets', 'cloudformation:DescribeStackResource'],
      resources: [services],
    }));
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadReleaseGates',
      actions: ['cloudwatch:DescribeAlarms'],
      resources: (props.v2 ? Object.values(target.alarms) : ['DuskApiRelease*'])
        .map(name => `arn:aws:cloudwatch:${this.region}:${this.account}:alarm:${name}`),
    }));
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadApiServices',
      actions: ['ecs:DescribeServices', 'ecs:DescribeTasks'],
      resources: [
        `arn:aws:ecs:${this.region}:${this.account}:service/${clusterName.valueAsString}/*`,
        `arn:aws:ecs:${this.region}:${this.account}:task/${clusterName.valueAsString}/*`,
      ],
    }));
    // ListTasks has no task resource; scope it to the cluster instead.
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'ListApiTasks',
      actions: ['ecs:ListTasks'],
      resources: ['*'],
      conditions: { ArnEquals: { 'ecs:cluster': clusterArn } },
    }));
    deployer.addToPolicy(new iam.PolicyStatement({
      sid: 'NeverChangeAnythingElse',
      effect: iam.Effect.DENY,
      actions: neverDeploy,
      resources: ['*'],
    }));

    new CfnOutput(this, 'ApiReleasePreparerRoleArn', { value: preparer.roleArn });
    new CfnOutput(this, 'ApiReleaseDeployerRoleArn', { value: deployer.roleArn });
  }
}
