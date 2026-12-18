import type { PluginSqlMigrationSpecV1, PluginSqlResourceV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type { SessionSearchHit } from '@harnessmate/protocol';

export const SESSION_SEARCH_FTS_SCHEMA_COMPONENT = 'session-search-fts';
export const SESSION_SEARCH_FTS_SCHEMA_VERSION = 1;

export function initializeSessionSearchFtsSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
      session_id UNINDEXED,
      item_id UNINDEXED,
      turn_id UNINDEXED,
      driver_id UNINDEXED,
      title,
      body
    );
  `);
}

export const sessionSearchFtsMigration: PluginSqlMigrationSpecV1 = {
  component: SESSION_SEARCH_FTS_SCHEMA_COMPONENT,
  targetVersion: SESSION_SEARCH_FTS_SCHEMA_VERSION,
  up(tx) {
    initializeSessionSearchFtsSchema(tx);
  },
};

export function escapeFts5Query(raw: string): string {
  return buildSafeFts5Query(raw);
}

export function buildSafeFts5Query(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const tokens = trimmed
    .replace(/["*^():+~]/g, ' ')
    .split(/\s+/)
    .map((tok) => tok.replace(/^-+/, '').trim())
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' ');
}

export function extractSearchTerms(raw: string): string[] {
  const stripped = raw
    .replace(/["*^():+~]/g, ' ')
    .split(/\s+/)
    .map((tok) => tok.replace(/^-+/, '').trim())
    .filter((tok) => tok.length > 0);
  const unique = [...new Set(stripped.length > 0 ? stripped : [raw.trim()].filter(Boolean))];
  return unique.sort((a, b) => b.length - a.length);
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildSafeHighlightedSnippet(
  body: string,
  terms: string[],
  windowChars = 160,
): { text: string; htmlSafe: string; highlights: Array<{ start: number; end: number }> } {
  const normalized = body.replace(/\s+/g, ' ').trim();
  if (!normalized) return { text: '', htmlSafe: '', highlights: [] };

  const lower = normalized.toLowerCase();
  let firstMatch = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (firstMatch < 0 || idx < firstMatch)) {
      firstMatch = idx;
    }
  }

  let start = 0;
  let end = Math.min(normalized.length, windowChars);
  if (firstMatch > 40) {
    start = Math.max(0, firstMatch - 40);
    end = Math.min(normalized.length, start + windowChars);
  }
  const prefix = start > 0 ? '...' : '';
  const suffix = end < normalized.length ? '...' : '';
  const snippetText = `${prefix}${normalized.slice(start, end)}${suffix}`;

  const lowerSnippet = snippetText.toLowerCase();
  const spans: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (!needle) continue;
    let pos = 0;
    while (pos < lowerSnippet.length) {
      const idx = lowerSnippet.indexOf(needle, pos);
      if (idx < 0) break;
      const spanEnd = idx + needle.length;
      const overlaps = spans.some((s) => !(spanEnd <= s.start || idx >= s.end));
      if (!overlaps) {
        spans.push({ start: idx, end: spanEnd });
      }
      pos = spanEnd;
    }
  }
  spans.sort((a, b) => a.start - b.start);

  let cursor = 0;
  let html = '';
  for (const span of spans) {
    if (span.start > cursor) {
      html += escapeHtml(snippetText.slice(cursor, span.start));
    }
    html += `<mark>${escapeHtml(snippetText.slice(span.start, span.end))}</mark>`;
    cursor = span.end;
  }
  if (cursor < snippetText.length) {
    html += escapeHtml(snippetText.slice(cursor));
  }
  return { text: snippetText, htmlSafe: html, highlights: spans };
}

/**
 * Domain repository owned by `hm.plugin.session-search-fts` for the FTS5 index projection.
 * Does NOT require scanning default `sessions`/`session_turn_items` tables when absent.
 */
export class SearchFtsRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated(): void {
    this.db.runMigration(sessionSearchFtsMigration);
  }

  indexSearchItem(entry: {
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    title: string;
    body: string;
  }): void {
    this.db.runImmediate((tx) => {
      if (!this.db.tableExists('session_search_fts')) return;
      tx.run('DELETE FROM session_search_fts WHERE item_id = ?', [entry.itemId]);
      tx.run(
        'INSERT INTO session_search_fts (session_id, item_id, turn_id, driver_id, title, body) VALUES (?, ?, ?, ?, ?, ?)',
        [entry.sessionId, entry.itemId, entry.turnId ?? '', entry.driverId, entry.title, entry.body],
      );
    });
  }

  deleteSessionSearchIndex(sessionId: string): void {
    this.db.runImmediate((tx) => {
      if (!this.db.tableExists('session_search_fts')) return;
      tx.run('DELETE FROM session_search_fts WHERE session_id = ?', [sessionId]);
    });
  }

  searchSessionFts(
    query: string,
    limit = 25,
  ): Array<{
    sessionId: string;
    itemId: string;
    turnId: string;
    driverId: string;
    title: string;
    snippet: string;
  }> {
    const res = this.searchSessionFtsV2({ q: query, limit });
    return res.hits.map((h) => ({
      sessionId: h.sessionId,
      itemId: h.itemId,
      turnId: h.turnId,
      driverId: h.driverId,
      title: h.sessionTitle,
      snippet: h.snippetText,
    }));
  }

  searchSessionFtsV2(opts: {
    q: string;
    workspaceId?: string;
    driverId?: string;
    fromTs?: number;
    toTs?: number;
    limit?: number;
    offset?: number;
    forceLikeFallback?: boolean;
  }): { hits: SessionSearchHit[]; fallbackUsed: boolean } {
    const rawQuery = opts.q.trim();
    if (!rawQuery) return { hits: [], fallbackUsed: false };

    const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
    const offset = Math.max(0, opts.offset ?? 0);
    const terms = extractSearchTerms(rawQuery);
    const ftsQuery = buildSafeFts5Query(rawQuery);

    return this.db.runRead((tx) => {
      const hasFts = this.db.tableExists('session_search_fts');
      const hasSessions = this.db.tableExists('sessions');
      const hasItems = this.db.tableExists('session_turn_items');

      const buildFilterClauses = (alias: { session: string; item: string; ftsDriverExpr: string }) => {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        if (opts.workspaceId && hasSessions) {
          clauses.push(`${alias.session}.workspace_id = ?`);
          params.push(opts.workspaceId);
        }
        if (opts.driverId) {
          if (hasSessions) {
            clauses.push(`(${alias.ftsDriverExpr} = ? OR ${alias.session}.harness_kind = ? OR ${alias.session}.harness_id = ?)`);
            params.push(opts.driverId, opts.driverId, opts.driverId);
          } else {
            clauses.push(`${alias.ftsDriverExpr} = ?`);
            params.push(opts.driverId);
          }
        }
        if (typeof opts.fromTs === 'number' && Number.isFinite(opts.fromTs) && (hasItems || hasSessions)) {
          clauses.push(
            hasItems && hasSessions
              ? `COALESCE(${alias.item}.created_at, ${alias.session}.updated_at) >= ?`
              : hasItems
                ? `${alias.item}.created_at >= ?`
                : `${alias.session}.updated_at >= ?`,
          );
          params.push(opts.fromTs);
        }
        if (typeof opts.toTs === 'number' && Number.isFinite(opts.toTs) && (hasItems || hasSessions)) {
          clauses.push(
            hasItems && hasSessions
              ? `COALESCE(${alias.item}.created_at, ${alias.session}.updated_at) <= ?`
              : hasItems
                ? `${alias.item}.created_at <= ?`
                : `${alias.session}.updated_at <= ?`,
          );
          params.push(opts.toTs);
        }
        return { clauses, params };
      };

      const runLikeFallback = (): SessionSearchHit[] => {
        if (!hasFts) return [];
        const searchTerms = terms.length > 1 ? terms.slice(0, 6) : [rawQuery];
        const likeClauses: string[] = [];
        const likeParams: unknown[] = [];
        for (const term of searchTerms) {
          const pat = `%${escapeLikePattern(term)}%`;
          likeClauses.push("(f.body LIKE ? ESCAPE '\\' OR f.title LIKE ? ESCAPE '\\')");
          likeParams.push(pat, pat);
        }
        const filter = buildFilterClauses({ session: 's', item: 'ti', ftsDriverExpr: 'f.driver_id' });
        const whereParts = [...likeClauses, ...filter.clauses];
        const rows = tx.query<{
          session_id: string;
          session_title: string;
          workspace_id: string;
          turn_id: string;
          turn_seq: number;
          item_id: string;
          block_type: string;
          body: string;
          driver_id: string;
          created_at: number;
        }>(
          `SELECT f.session_id,
                  ${hasSessions ? 'COALESCE(s.title, f.title)' : 'f.title'} AS session_title,
                  ${hasSessions ? "COALESCE(s.workspace_id, '')" : "''"} AS workspace_id,
                  f.turn_id,
                  ${hasItems ? 'COALESCE(ti.seq, 0)' : '0'} AS turn_seq,
                  f.item_id,
                  ${hasItems ? "COALESCE(ti.block_type, 'assistant_text')" : "'assistant_text'"} AS block_type,
                  f.body,
                  f.driver_id,
                  ${hasItems && hasSessions ? 'COALESCE(ti.created_at, s.updated_at, 0)' : hasItems ? 'COALESCE(ti.created_at, 0)' : '0'} AS created_at
           FROM session_search_fts f
           ${hasSessions ? 'LEFT JOIN sessions s ON s.id = f.session_id' : ''}
           ${hasItems ? 'LEFT JOIN session_turn_items ti ON ti.item_id = f.item_id' : ''}
           WHERE ${whereParts.join(' AND ')}
           ORDER BY created_at DESC
           LIMIT ? OFFSET ?`,
          [...likeParams, ...filter.params, limit, offset],
        );
        return rows.map((row) => {
          const snippet = buildSafeHighlightedSnippet(row.body || row.session_title, terms);
          return {
            sessionId: row.session_id,
            sessionTitle: row.session_title,
            workspaceId: row.workspace_id,
            turnId: row.turn_id,
            turnSeq: row.turn_seq ?? 0,
            itemId: row.item_id,
            blockType: row.block_type || 'assistant_text',
            snippetText: snippet.text,
            snippetHtmlSafe: snippet.htmlSafe,
            highlights: snippet.highlights,
            driverId: row.driver_id,
            createdAt: row.created_at,
          };
        });
      };

      if (!hasFts) return { hits: [], fallbackUsed: false };
      if (opts.forceLikeFallback || !ftsQuery) {
        return { hits: runLikeFallback(), fallbackUsed: true };
      }

      try {
        const filter = buildFilterClauses({ session: 's', item: 'ti', ftsDriverExpr: 'f.driver_id' });
        const whereParts = ['session_search_fts MATCH ?', ...filter.clauses];
        const rows = tx.query<{
          session_id: string;
          session_title: string;
          workspace_id: string;
          turn_id: string;
          turn_seq: number;
          item_id: string;
          block_type: string;
          body: string;
          driver_id: string;
          created_at: number;
        }>(
          `SELECT f.session_id,
                  ${hasSessions ? 'COALESCE(s.title, f.title)' : 'f.title'} AS session_title,
                  ${hasSessions ? "COALESCE(s.workspace_id, '')" : "''"} AS workspace_id,
                  f.turn_id,
                  ${hasItems ? 'COALESCE(ti.seq, 0)' : '0'} AS turn_seq,
                  f.item_id,
                  ${hasItems ? "COALESCE(ti.block_type, 'assistant_text')" : "'assistant_text'"} AS block_type,
                  f.body,
                  f.driver_id,
                  ${hasItems && hasSessions ? 'COALESCE(ti.created_at, s.updated_at, 0)' : hasItems ? 'COALESCE(ti.created_at, 0)' : '0'} AS created_at
           FROM session_search_fts f
           ${hasSessions ? 'LEFT JOIN sessions s ON s.id = f.session_id' : ''}
           ${hasItems ? 'LEFT JOIN session_turn_items ti ON ti.item_id = f.item_id' : ''}
           WHERE ${whereParts.join(' AND ')}
           ORDER BY bm25(session_search_fts) ASC, created_at DESC
           LIMIT ? OFFSET ?`,
          [ftsQuery, ...filter.params, limit, offset],
        );

        if (rows.length === 0 && /[\u4e00-\u9fff]/.test(rawQuery)) {
          const likeHits = runLikeFallback();
          if (likeHits.length > 0) {
            return { hits: likeHits, fallbackUsed: true };
          }
        }

        const hits: SessionSearchHit[] = rows.map((row) => {
          const snippet = buildSafeHighlightedSnippet(row.body || row.session_title, terms);
          return {
            sessionId: row.session_id,
            sessionTitle: row.session_title,
            workspaceId: row.workspace_id,
            turnId: row.turn_id,
            turnSeq: row.turn_seq ?? 0,
            itemId: row.item_id,
            blockType: row.block_type || 'assistant_text',
            snippetText: snippet.text,
            snippetHtmlSafe: snippet.htmlSafe,
            highlights: snippet.highlights,
            driverId: row.driver_id,
            createdAt: row.created_at,
          };
        });
        return { hits, fallbackUsed: false };
      } catch {
        return { hits: runLikeFallback(), fallbackUsed: true };
      }
    });
  }
}
