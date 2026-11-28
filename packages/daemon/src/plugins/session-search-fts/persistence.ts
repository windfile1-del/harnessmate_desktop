import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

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
