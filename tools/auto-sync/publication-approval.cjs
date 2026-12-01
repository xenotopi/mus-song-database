'use strict';

const assert = require('node:assert/strict');
const config = require('./config.json');
const {revisions, sha} = require('./policy.cjs');

const approvalEnvironment = 'musdb-pages-approval';
const digestPattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;

function assertOwnerDispatch(env, path) {
  const owner = env.MUSDB_EVENT_ACTOR_ID;
  assert.match(owner ?? '', /^[1-9]\d*$/, 'Missing approved GitHub actor');
  assert.equal(env.GITHUB_ACTOR_ID, owner, 'Unapproved manual publisher');
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1', 'Manual approval cannot be reused on a rerun');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(env.GITHUB_REPOSITORY, config.repository);
  assert.equal(env.GITHUB_REPOSITORY_ID, config.signedReadiness.repositoryId);
  assert.equal(env.GITHUB_REF, 'refs/heads/' + config.branch);
  assert.equal(env.MUSDB_RUN_REF_PROTECTED, 'true');
  assert.equal(env.GITHUB_WORKFLOW_REF, config.repository + '/' + path + '@' + env.GITHUB_REF);
  assert.match(env.GITHUB_SHA ?? '', commitPattern);
  assert.match(env.GITHUB_RUN_ID ?? '', /^[1-9]\d*$/);
  return owner;
}

function approvalBinding({kind, env, path, target, receiptSha256, inventorySha256, incident}) {
  const actorId = assertOwnerDispatch(env, path);
  assert.ok(['publish', 'recovery'].includes(kind));
  for (const digest of [receiptSha256, inventorySha256]) assert.match(digest ?? '', digestPattern);
  assert.equal(kind === 'recovery', !!incident);
  return {version: 1, kind, repositoryId: config.signedReadiness.repositoryId, workflow: path,
    runId: env.GITHUB_RUN_ID, attempt: 1, actorId, sourceSha: env.GITHUB_SHA,
    ...revisions(target), receiptSha256, inventorySha256, ...(incident ? {incident} : {})};
}

function approvalComment(binding) {
  return 'MUSDB ' + binding.kind + ' ' + sha(JSON.stringify(binding));
}

async function verifyApproval(http, binding) {
  const [response, runResponse] = await Promise.all([
    http.gh('/actions/runs/' + binding.runId + '/approvals'),
    http.gh('/actions/runs/' + binding.runId),
  ]);
  const run = runResponse.json();
  assert.ok(String(run.id) === binding.runId && run.run_attempt === 1 &&
    run.path === binding.workflow && run.head_branch === config.branch && run.event === 'workflow_dispatch' &&
    run.head_sha === binding.sourceSha && run.repository?.id === Number(binding.repositoryId) &&
    run.head_repository?.id === Number(binding.repositoryId) &&
    String(run.actor?.id) === binding.actorId && String(run.triggering_actor?.id) === binding.actorId,
  'Manual approval run identity changed');
  const history = response.json();
  assert.ok(Array.isArray(history) && history.length <= 100, 'Approval history unavailable');
  const reviews = history.filter(review => review.environments?.some(environment => environment.name === approvalEnvironment));
  assert.equal(reviews.length, 1, 'Exactly one bound approval is required');
  const [review] = reviews;
  assert.equal(review.state, 'approved', 'Approval was denied');
  assert.equal(String(review.user?.id), binding.actorId, 'Approval actor differs from the approved operator');
  assert.equal(review.comment, approvalComment(binding), 'Approval does not bind this run and package');
}

module.exports = {assertOwnerDispatch, approvalBinding, approvalComment, verifyApproval};
