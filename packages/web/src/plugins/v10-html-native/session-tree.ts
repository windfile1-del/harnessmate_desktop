import type { Session } from '@harnessmate/protocol';

export const COLLAPSED_PARENTS_STORAGE_KEY = 'hm-native-v10:collapsedParents';

export interface SessionTreeNode {
  session: Session;
  depth: number;
  children: SessionTreeNode[];
  totalDescendants: number;
  hasRunningDescendant: boolean;
  hasApprovalDescendant: boolean;
}

/**
 * Returns true when a session is a HarnessMate subagent child session rather than
 * a standalone session or a user-created fork (`forkMode` set).
 */
export function isSubagentChildSession(session: Session): boolean {
  return Boolean(session.parentSessionId && !session.forkMode);
}

/**
 * Groups subagent child sessions under their parent session when the parent is
 * present in the same visible list. Handles orphans, archived parents, and
 * cycles safely so no session is ever hidden.
 */
export function buildSessionTree(
  sessions: readonly Session[],
  options?: { flatten?: boolean },
): SessionTreeNode[] {
  if (options?.flatten) {
    return sessions.map((session) => ({
      session,
      depth: 0,
      children: [],
      totalDescendants: 0,
      hasRunningDescendant: false,
      hasApprovalDescendant: false,
    }));
  }

  const byId = new Map<string, Session>();
  for (const session of sessions) byId.set(session.id, session);

  const childrenByParent = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (
      parentId &&
      parentId !== session.id &&
      byId.has(parentId) &&
      isSubagentChildSession(session)
    ) {
      const bucket = childrenByParent.get(parentId);
      if (bucket) bucket.push(session);
      else childrenByParent.set(parentId, [session]);
    } else {
      roots.push(session);
    }
  }

  const built = new Set<string>();
  const buildNode = (session: Session, depth: number, stack: Set<string>): SessionTreeNode => {
    built.add(session.id);
    stack.add(session.id);
    const childSessions = childrenByParent.get(session.id) ?? [];
    const children: SessionTreeNode[] = [];
    let totalDescendants = 0;
    let hasRunningDescendant = false;
    let hasApprovalDescendant = false;
    for (const child of childSessions) {
      if (stack.has(child.id) || built.has(child.id)) continue;
      const node = buildNode(child, depth + 1, stack);
      children.push(node);
      totalDescendants += 1 + node.totalDescendants;
      if (child.status === 'running' || node.hasRunningDescendant) hasRunningDescendant = true;
      if (
        child.status === 'awaiting_approval' ||
        Boolean(child.pendingApprovalCount) ||
        node.hasApprovalDescendant
      ) {
        hasApprovalDescendant = true;
      }
    }
    stack.delete(session.id);
    return {
      session,
      depth,
      children,
      totalDescendants,
      hasRunningDescendant,
      hasApprovalDescendant,
    };
  };

  const result: SessionTreeNode[] = [];
  for (const root of roots) {
    if (!built.has(root.id)) result.push(buildNode(root, 0, new Set()));
  }
  // Cycle safeguard: surface any unreached sessions as top-level nodes.
  for (const session of sessions) {
    if (!built.has(session.id)) result.push(buildNode(session, 0, new Set()));
  }
  return result;
}

export function loadCollapsedParents(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_PARENTS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

export function saveCollapsedParents(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_PARENTS_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage may be unavailable in restricted environments.
  }
}
