'use strict';

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {appendFileSync} = require('node:fs');

const repository = 'xenotopi/mus-song-database';
const repositoryId = 1318600615;
const actorId = 311514545;
const environment = 'musdb-pages-approval';
const workflow = '.github/workflows/auto-sync-approval-only-trial.yml';
const ref = 'refs/heads/main';

function bindTrial(env) {
  assert.ok(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REPOSITORY === repository &&
    env.GITHUB_REPOSITORY_ID === String(repositoryId) && env.GITHUB_REF === ref &&
    env.GITHUB_REF_PROTECTED === 'true' && env.GITHUB_ACTOR_ID === String(actorId) &&
    env.GITHUB_RUN_ATTEMPT === '1' && env.GITHUB_WORKFLOW_REF === repository + '/' + workflow + '@' + ref &&
    /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? '') && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? ''),
  'TRIAL_CONTEXT_MISMATCH');
  return {trial: 'AUTO-SYNC-67-APPROVAL-ONLY-V1', repository, repositoryId, workflow, environment,
    runId: env.GITHUB_RUN_ID, sourceSha: env.GITHUB_SHA, actorId, attempt: 1};
}

function trialComment(binding, environmentId) {
  const digest = createHash('sha256').update(JSON.stringify({...binding, environmentId})).digest('hex');
  return 'MUSDB approval-only trial ' + digest;
}

function githubReader(token, fetcher) {
  assert.ok(typeof token === 'string' && token.length > 0, 'GITHUB_TOKEN_MISSING');
  return async (resource, stage) => {
    let response;
    try {
      response = await fetcher('https://api.github.com/repos/' + repository + resource, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {accept: 'application/vnd.github+json', authorization: 'Bearer ' + token,
          'x-github-api-version': '2026-03-10'}
      });
    } catch {
      throw Error(stage + '_TRANSPORT_FAILED');
    }
    assert.ok(response.status === 200, stage + '_HTTP_' + response.status);
    try {
      return await response.json();
    } catch {
      throw Error(stage + '_INVALID_JSON');
    }
  };
}

async function checkConfiguration(get, binding) {
  const resource = '/environments/' + environment;
  const [settings, branches, main] = await Promise.all([
    get(resource, 'ENVIRONMENT'),
    get(resource + '/deployment-branch-policies?per_page=100', 'BRANCH_POLICY'),
    get('/branches/main', 'MAIN')
  ]);
  assert.ok(main?.protected === true && main.commit?.sha === binding.sourceSha, 'MAIN_CHANGED_OR_UNPROTECTED');
  const rules = settings?.protection_rules?.filter?.(rule => rule.type === 'required_reviewers');
  const review = rules?.[0];
  assert.ok(settings?.name === environment && Number.isSafeInteger(settings.id) && settings.id > 0 &&
    settings.can_admins_bypass === false && rules?.length === 1 && review.prevent_self_review === false &&
    review.reviewers?.length === 1 && review.reviewers[0].type === 'User' &&
    review.reviewers[0].reviewer?.id === actorId &&
    settings.deployment_branch_policy?.custom_branch_policies === true &&
    settings.deployment_branch_policy.protected_branches === false, 'ENVIRONMENT_PROTECTION_MISMATCH');
  assert.ok(branches?.total_count === 1 && branches.branch_policies?.length === 1 &&
    branches.branch_policies[0].name === 'main' && branches.branch_policies[0].type === 'branch',
  'ENVIRONMENT_BRANCH_POLICY_MISMATCH');
  return settings.id;
}

async function runTrial(phase, {env = process.env, fetcher = fetch} = {}) {
  assert.ok(phase === 'prepare' || phase === 'verify', 'TRIAL_PHASE_INVALID');
  const binding = bindTrial(env);
  const get = githubReader(env.GITHUB_TOKEN, fetcher);
  const environmentId = await checkConfiguration(get, binding);
  const comment = trialComment(binding, environmentId);
  if (phase === 'prepare') return {runId: binding.runId, comment};

  const resource = '/actions/runs/' + binding.runId;
  const [run, history] = await Promise.all([get(resource, 'RUN'), get(resource + '/approvals', 'APPROVAL_HISTORY')]);
  assert.ok(Number.isSafeInteger(run?.id) && String(run.id) === binding.runId && run.run_attempt === 1 &&
    run.head_sha === binding.sourceSha && run.head_branch === 'main' && run.event === 'workflow_dispatch' &&
    run.path === workflow && run.repository?.id === repositoryId && run.repository.full_name === repository &&
    run.head_repository?.id === repositoryId && run.head_repository.full_name === repository &&
    run.actor?.id === actorId && run.triggering_actor?.id === actorId, 'RUN_IDENTITY_MISMATCH');
  assert.ok(Array.isArray(history) && history.every(item => Array.isArray(item?.environments)),
    'APPROVAL_HISTORY_INVALID');
  const reviews = history.filter(item => item.environments.some(entry => entry?.name === environment));
  assert.ok(reviews.length === 1, 'EXPECTED_ONE_TRIAL_APPROVAL');
  const [review] = reviews;
  assert.ok(review.environments.length === 1 && review.environments[0].id === environmentId &&
    review.state === 'approved' && review.user?.id === actorId && review.comment === comment,
  'TRIAL_APPROVAL_MISMATCH');
  return {runId: binding.runId, approval: 'PASS'};
}

module.exports = {runTrial};

if (require.main === module) {
  const phase = process.argv[2];
  runTrial(phase).then(result => {
    if (phase === 'prepare') {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        '## Approval-only trial\n\nApprove Run ' + result.runId + ' with this exact comment:\n\n' +
        '`' + result.comment + '`\n');
    } else {
      console.log(JSON.stringify(result));
    }
  }).catch(error => {
    const code = /^[A-Z0-9_]{3,80}$/.test(error.message) ? error.message : 'UNCONFIRMED';
    console.error('APPROVAL_ONLY_TRIAL_FAIL ' + code);
    process.exitCode = 1;
  });
}
