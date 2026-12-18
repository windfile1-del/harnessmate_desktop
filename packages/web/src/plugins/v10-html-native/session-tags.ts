const TAGS_STORAGE_KEY = 'hm.v10.session-tags.v1';
const PROMPT_HISTORY_KEY = 'hm.v10.prompt-history.v1';
const MAX_HISTORY_PER_WORKSPACE = 50;

export const PRESET_SESSION_TAGS = [
  '功能开发',
  '缺陷排查',
  '代码审查',
  '架构设计',
  '待跟进',
  '重要',
] as const;

export type SessionTagMap = Record<string, string[]>;

export function loadSessionTags(): SessionTagMap {
  try {
    const raw = localStorage.getItem(TAGS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SessionTagMap = {};
    for (const [sid, list] of Object.entries(parsed)) {
      if (Array.isArray(list)) {
        const clean = list
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim().slice(0, 20));
        if (clean.length > 0) out[sid] = [...new Set(clean)].slice(0, 6);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSessionTags(map: SessionTagMap): boolean {
  try {
    localStorage.setItem(TAGS_STORAGE_KEY, JSON.stringify(map));
    window.dispatchEvent(new CustomEvent('hm-v10-tags-changed'));
    return true;
  } catch {
    return false;
  }
}

export function toggleSessionTag(sessionId: string, rawTag: string): SessionTagMap {
  const tag = rawTag.trim().slice(0, 20);
  const current = loadSessionTags();
  if (!tag) return current;
  const list = current[sessionId] ?? [];
  const exists = list.includes(tag);
  const next = exists ? list.filter((t) => t !== tag) : [...list, tag].slice(0, 6);
  const updated: SessionTagMap = { ...current };
  if (next.length > 0) updated[sessionId] = next;
  else delete updated[sessionId];
  saveSessionTags(updated);
  return updated;
}

export function loadPromptHistory(workspaceId: string): string[] {
  try {
    const raw = localStorage.getItem(PROMPT_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const list = parsed?.[workspaceId];
    if (!Array.isArray(list)) return [];
    return list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

export function recordPromptHistory(workspaceId: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/')) return;
  try {
    const raw = localStorage.getItem(PROMPT_HISTORY_KEY);
    const parsed: Record<string, string[]> = raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
    const prev = Array.isArray(parsed[workspaceId]) ? parsed[workspaceId]! : [];
    const deduped = [trimmed, ...prev.filter((item) => item !== trimmed)].slice(0, MAX_HISTORY_PER_WORKSPACE);
    parsed[workspaceId] = deduped;
    localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(parsed));
  } catch {
    // storage optional
  }
}
