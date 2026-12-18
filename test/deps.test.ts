import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computePlan, extractDependencies, type PlanInput } from '../src/deps.ts';

const PRIO = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
const t = (key: string, o: Partial<PlanInput> = {}): PlanInput => ({ key, priority: 'Medium', rank: 0, created: '2026-01-01', dependsOn: [], done: false, ignoreDependencies: false, ...o });

test('dependencies come first, then priority, then rank', () => {
  const plan = computePlan(
    [t('A', { priority: 'Low', rank: 0 }), t('B', { priority: 'Highest', rank: 1, dependsOn: ['A'] }), t('C', { priority: 'High', rank: 2 }), t('D', { priority: 'High', rank: 3 })],
    PRIO,
  );
  // A inherits Highest from B, so A goes first, then B, then C/D by rank.
  assert.deepEqual(plan.order, ['A', 'B', 'C', 'D']);
  assert.deepEqual(plan.waitingOn.B, ['A']);
  assert.deepEqual(plan.cycles, []);
});

test('done tickets are excluded and no longer block', () => {
  const plan = computePlan([t('A', { done: true }), t('B', { dependsOn: ['A'] })], PRIO);
  assert.deepEqual(plan.order, ['B']);
  assert.deepEqual(plan.waitingOn.B, []);
});

test('pin pulls the ticket and its blockers to the front', () => {
  const plan = computePlan(
    [t('X', { priority: 'Highest' }), t('Y', { priority: 'Lowest' }), t('Z', { priority: 'Lowest', dependsOn: ['Y'], pinnedAt: 5 })],
    PRIO,
  );
  assert.deepEqual(plan.order, ['Y', 'Z', 'X']);
});

test('cycles are reported and ignoreDependencies breaks them', () => {
  const p1 = computePlan([t('A', { dependsOn: ['B'] }), t('B', { dependsOn: ['A'] }), t('C')], PRIO);
  assert.deepEqual(p1.order[0], 'C');
  assert.deepEqual([...p1.cycles].sort(), ['A', 'B']);
  const p2 = computePlan([t('A', { dependsOn: ['B'], ignoreDependencies: true }), t('B', { dependsOn: ['A'] })], PRIO);
  assert.deepEqual(p2.order, ['A', 'B']);
  assert.deepEqual(p2.cycles, []);
});

test('extractDependencies honours link direction per type', () => {
  const links = [
    { type: { name: 'Blocks' }, inwardIssue: { key: 'P-1', fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } } },
    { type: { name: 'Blocks' }, outwardIssue: { key: 'P-2' } }, // this blocks P-2 → not a dependency
    { type: { name: 'Dependency' }, outwardIssue: { key: 'P-3' } }, // this depends on P-3
    { type: { name: 'Relates' }, outwardIssue: { key: 'P-4' } },
  ];
  const deps = extractDependencies(links, [{ name: 'Blocks', waitsOn: 'inward' }, { name: 'Dependency', waitsOn: 'outward' }]);
  assert.deepEqual(deps.map((d) => d.key), ['P-1', 'P-3']);
  assert.equal(deps[0].statusCategory, 'new');
});
