import type { DependencyLinkType } from './config.ts';

export interface JiraLinkedRef {
  key: string;
  summary?: string;
  status?: string;
  statusCategory?: string;
}

/** Shape of a Jira `issuelinks` entry (only the fields we use). */
export interface JiraIssueLink {
  type: { name: string; inward?: string; outward?: string };
  inwardIssue?: { key: string; fields?: { summary?: string; status?: { name?: string; statusCategory?: { key?: string; name?: string } } } };
  outwardIssue?: JiraIssueLink['inwardIssue'];
}

/**
 * Returns the issues this issue waits for, according to the configured link types.
 * In Jira, an issue's link with `inwardIssue: Y` reads "this <inward phrase> Y"
 * (e.g. "is blocked by Y"), and `outwardIssue: Y` reads "this <outward phrase> Y".
 */
export function extractDependencies(links: JiraIssueLink[] | undefined, types: DependencyLinkType[]): JiraLinkedRef[] {
  const out: JiraLinkedRef[] = [];
  for (const link of links ?? []) {
    const t = types.find((x) => x.name.toLowerCase() === link.type?.name?.toLowerCase());
    if (!t) continue;
    const other = t.waitsOn === 'inward' ? link.inwardIssue : link.outwardIssue;
    if (!other?.key) continue;
    out.push({
      key: other.key,
      summary: other.fields?.summary,
      status: other.fields?.status?.name,
      statusCategory: other.fields?.status?.statusCategory?.key,
    });
  }
  return out;
}

export interface PlanInput {
  key: string;
  priority: string;
  rank: number;
  created: string;
  pinnedAt?: number;
  /** In-set dependency keys. */
  dependsOn: string[];
  done: boolean;
  ignoreDependencies: boolean;
}

export interface Plan {
  /** Execution order of all not-done tickets. */
  order: string[];
  /** Not-done in-set dependencies per ticket. */
  waitingOn: Record<string, string[]>;
  /** Ticket keys that are part of a dependency cycle. */
  cycles: string[];
}

export function priorityIndex(priority: string, order: string[]): number {
  const i = order.findIndex((p) => p.toLowerCase() === (priority ?? '').toLowerCase());
  return i === -1 ? Math.floor(order.length / 2) : i;
}

/**
 * Topologically orders tickets (dependencies first). Among tickets that are
 * ready at the same time: pinned (most recent pin first), then Jira priority,
 * then board rank, then creation date.
 *
 * Pins and priority are inherited by dependencies: if a High ticket waits on a
 * Low one, the Low one is scheduled as High, so "work on X now" pulls X's
 * blockers forward too.
 */
export function computePlan(items: PlanInput[], priorityOrder: string[]): Plan {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const active = items.filter((i) => !i.done);
  const activeKeys = new Set(active.map((i) => i.key));

  const waitingOn: Record<string, string[]> = {};
  for (const t of active) {
    waitingOn[t.key] = t.ignoreDependencies ? [] : t.dependsOn.filter((d) => activeKeys.has(d) && d !== t.key);
  }

  // Effective pin/priority, propagated from dependents to their dependencies.
  const effPin = new Map<string, number>();
  const effPrio = new Map<string, number>();
  for (const t of active) {
    effPin.set(t.key, t.pinnedAt ?? 0);
    effPrio.set(t.key, priorityIndex(t.priority, priorityOrder));
  }
  // Fixed-point iteration (graphs are small; bounded by node count for cycles).
  for (let changed = true, guard = 0; changed && guard <= active.length; guard++) {
    changed = false;
    for (const t of active) {
      for (const d of waitingOn[t.key]) {
        if (effPin.get(t.key)! > effPin.get(d)!) {
          effPin.set(d, effPin.get(t.key)!);
          changed = true;
        }
        if (effPrio.get(t.key)! < effPrio.get(d)!) {
          effPrio.set(d, effPrio.get(t.key)!);
          changed = true;
        }
      }
    }
  }

  const cmp = (a: string, b: string): number => {
    const pa = effPin.get(a)!, pb = effPin.get(b)!;
    if (pa !== pb) return pb - pa;
    const ra = effPrio.get(a)!, rb = effPrio.get(b)!;
    if (ra !== rb) return ra - rb;
    const ta = byKey.get(a)!, tb = byKey.get(b)!;
    if (ta.rank !== tb.rank) return ta.rank - tb.rank;
    return (ta.created ?? '').localeCompare(tb.created ?? '');
  };

  // Kahn's algorithm with a priority-sorted ready list.
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const t of active) {
    indegree.set(t.key, waitingOn[t.key].length);
    for (const d of waitingOn[t.key]) {
      if (!dependents.has(d)) dependents.set(d, []);
      dependents.get(d)!.push(t.key);
    }
  }
  const ready = active.filter((t) => indegree.get(t.key) === 0).map((t) => t.key);
  const order: string[] = [];
  while (ready.length) {
    ready.sort(cmp);
    const k = ready.shift()!;
    order.push(k);
    for (const dep of dependents.get(k) ?? []) {
      indegree.set(dep, indegree.get(dep)! - 1);
      if (indegree.get(dep) === 0) ready.push(dep);
    }
  }
  const cycles = active.map((t) => t.key).filter((k) => !order.includes(k)).sort(cmp);
  order.push(...cycles);
  return { order, waitingOn, cycles };
}
