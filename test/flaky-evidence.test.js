'use strict';
// A flaky group carries the evidence for its verdict, so a reader can weigh
// it: the run of the same commit that passed (same-commit-passed), or the
// branch where it alternated with passing runs (alternated). Same-commit is
// checked first, as the verdict is.
const test = require('node:test');
const assert = require('node:assert');
const {groupFailures} = require('../lib/group');
const {CountinghouseError} = require('countinghouse/lib/countinghouse-error');
const ctx = {error: (code, message, details) => CountinghouseError.module(code, message, details)};
const handler = require('../handlers/dedupeService/group');

const A = 'a'.repeat(64);
const run = (m, conclusion, signature, {commit = String(m).padStart(7, '0'), branch = 'main', passedOnRerun} = {}) => ({
  runId: String(1000 + m),
  conclusion,
  commit,
  branch,
  createdAt: `2026-11-11T10:${String(m).padStart(2, '0')}:00Z`,
  ...(signature ? {signature} : {}),
  ...(passedOnRerun === undefined ? {} : {passedOnRerun})
});
const at = (m) => `2026-11-11T10:${String(m).padStart(2, '0')}:00Z`;

test('same commit passed: the commit and the runs of it that passed, nearest the failure first, at most three', () => {
  const C = 'c0ffee1';
  const runs = [run(10, 'failure', A, {commit: C}), run(2, 'success', null, {commit: C}), run(12, 'success', null, {commit: C}),
    run(30, 'success', null, {commit: C}), run(40, 'success', null, {commit: C}), run(5, 'success', null, {commit: 'other00'})];
  const g = groupFailures(50, runs).groups[0];
  assert.strictEqual(g.verdict, 'flaky');
  assert.deepStrictEqual(g.evidence, {rule: 'same-commit-passed', commit: C,
    passed: [{runId: '1012', createdAt: at(12)}, {runId: '1002', createdAt: at(2)}, {runId: '1030', createdAt: at(30)}]});
});

test('its own re-run passed: that run, marked rerun', () => {
  const g = groupFailures(50, [run(10, 'failure', A, {passedOnRerun: true}), run(5, 'success')]).groups[0];
  assert.strictEqual(g.verdict, 'flaky');
  assert.deepStrictEqual(g.evidence, {rule: 'same-commit-passed', commit: '0000010', passed: [{runId: '1010', createdAt: at(10), rerun: true}]});
});

test('alternated: the branch and how many times it switched', () => {
  const runs = [run(1, 'failure', A, {branch: 'dev'}), run(2, 'success', null, {branch: 'dev'}), run(3, 'failure', A, {branch: 'dev'}),
    run(4, 'success', null, {branch: 'dev'}), run(5, 'failure', A, {branch: 'dev'})];
  const g = groupFailures(50, runs).groups[0];
  assert.strictEqual(g.verdict, 'flaky');
  assert.deepStrictEqual(g.evidence, {rule: 'alternated', branch: 'dev', times: 4});
});

test('same commit first, as the verdict is; no evidence on a new or recurring group', () => {
  const runs = [run(1, 'failure', A, {commit: 'c1'}), run(2, 'success', null, {commit: 'c1'}), run(3, 'failure', A), run(4, 'success'), run(5, 'failure', A)];
  assert.strictEqual(groupFailures(50, runs).groups[0].evidence.rule, 'same-commit-passed');
  for (const runs2 of [[run(1, 'failure', A)], [run(1, 'failure', A), run(2, 'failure', A)]]) {
    const g = groupFailures(50, runs2).groups[0];
    assert.notStrictEqual(g.verdict, 'flaky');
    assert.ok(!('evidence' in g), JSON.stringify(g));
  }
});

test('a tie between branches names the branch of its latest failure; another failure\'s passing re-run on the commit is marked rerun', () => {
  const alt = (branch, m0) => [run(m0, 'failure', A, {branch}), run(m0 + 1, 'success', null, {branch}), run(m0 + 2, 'failure', A, {branch})];
  const g = groupFailures(50, [...alt('old', 1), ...alt('fresh', 20)]).groups[0];
  assert.deepStrictEqual(g.evidence, {rule: 'alternated', branch: 'fresh', times: 2});
  const B = 'b'.repeat(64);
  const other = groupFailures(50, [run(10, 'failure', A, {commit: 'c9'}), run(11, 'failure', B, {commit: 'c9', passedOnRerun: true})]).groups.find((x) => x.signature === A);
  assert.deepStrictEqual(other.evidence, {rule: 'same-commit-passed', commit: 'c9', passed: [{runId: '1011', createdAt: at(11), rerun: true}]});
});

test('the schema ties evidence to the flaky verdict', () => {
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').dedupeService.group.output);
  const base = {signature: A, count: 1, runIds: ['1'], firstSeen: {runId: '1', commit: 'c', createdAt: at(1)}, lastSeen: {runId: '1', commit: 'c', createdAt: at(1)}};
  const ev = {rule: 'alternated', branch: 'main', times: 2};
  assert.strictEqual(validate({groups: [{...base, verdict: 'flaky'}], latest: null}), false, 'flaky without evidence');
  assert.strictEqual(validate({groups: [{...base, verdict: 'new', evidence: ev}], latest: null}), false, 'evidence on new');
  assert.strictEqual(validate({groups: [{...base, verdict: 'flaky', evidence: ev}], latest: null}), true, JSON.stringify(validate.errors));
});

test('the handler\'s output carries it, and matches its schema', async () => {
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').dedupeService.group.output);
  const {output} = await handler({window: 50, runs: [run(10, 'failure', A, {passedOnRerun: true}), run(5, 'success')]}, ctx);
  assert.strictEqual(output.groups[0].evidence.rule, 'same-commit-passed');
  assert.ok(validate(output), JSON.stringify(validate.errors));
});

test('the branch is bounded: a longer one is refused on input, and the output schema bounds it and the evidence\'s commit and run ids', async () => {
  await assert.rejects(handler({window: 50, runs: [run(1, 'failure', A, {branch: 'b'.repeat(257)})]}, ctx), (err) => err.code === 'INPUT_REJECTED');
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').dedupeService.group.output);
  const base = {signature: A, count: 1, runIds: ['1'], firstSeen: {runId: '1', commit: 'c', createdAt: at(1)}, lastSeen: {runId: '1', commit: 'c', createdAt: at(1)}, verdict: 'flaky'};
  assert.strictEqual(validate({groups: [{...base, evidence: {rule: 'alternated', branch: 'b'.repeat(257), times: 2}}], latest: null}), false);
  assert.strictEqual(validate({groups: [{...base, evidence: {rule: 'same-commit-passed', commit: 'not hex', passed: [{runId: '1', createdAt: at(1)}]}}], latest: null}), false);
  assert.strictEqual(validate({groups: [{...base, evidence: {rule: 'same-commit-passed', commit: 'c0ffee1', passed: [{runId: 'x', createdAt: at(1)}]}}], latest: null}), false);
});
