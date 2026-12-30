import { useId, useState } from 'react';
import type { TaskLedgerCompareInputsResult } from '@harnessmate/protocol';
import { Icon } from './blue-ui';
import {
  buildCompareResultMap,
  formatCompareTimestamp,
  formatCompareWorkspaceDegradation,
  isComparableVerificationRecord,
  normalizeVerificationList,
  resolveRowComparePresentation,
  type NormalizedRowCompare,
  type NormalizedVerificationRecord,
} from './verification-records';
import verificationCss from './verification-records.css?inline';

export interface VerificationRecordsProps {
  verifications: unknown;
  loading?: boolean;
  refreshing?: boolean;
  error?: string;
  onRefresh?: () => void;
  refreshDisabled?: boolean;
  onCompare?: () => void;
  comparing?: boolean;
  compareDisabled?: boolean;
  compareResult?: TaskLedgerCompareInputsResult | null;
  compareError?: string | null;
  compareNotice?: string | null;
  defaultExpandedOlder?: boolean;
}

function VerificationItem({
  record,
  compare,
}: {
  record: NormalizedVerificationRecord;
  compare: NormalizedRowCompare | null;
}) {
  return (
    <li className="vr-list-item">
      <article
        className="vr-item"
        data-testid="v10-verification-item"
        data-original-index={record.originalIndex}
        data-source={record.sourceKind}
        data-outcome={record.statusTone}
        data-freshness={record.freshness}
        data-reverify={String(record.needsReverify)}
        data-change-source={record.changeSource ?? undefined}
        data-compare-status={compare?.status ?? undefined}
      >
        <div className="vr-item-top">
          <div className="vr-badges">
            <span className="vr-pill" data-tone={record.statusTone}>
              {record.statusLabel}
            </span>
            <span className="vr-pill" data-tone="muted">
              {record.outcomeLabel}
            </span>
            <span
              className={`vr-pill${record.needsReverify ? ' vr-reverify-pill' : ''}`}
              data-tone={record.freshnessTone}
            >
              {record.freshnessLabel}
            </span>
          </div>
          {record.isoTimestamp ? (
            <time className="vr-time" dateTime={record.isoTimestamp}>
              {record.formattedTime}
            </time>
          ) : (
            <span className="vr-time">{record.formattedTime}</span>
          )}
        </div>

        <code className="vr-cmd">{record.command}</code>

        <div className="vr-details">
          <p className="vr-detail-line">{record.statusDetail}</p>
          <p
            className="vr-detail-line"
            data-tone={record.needsReverify ? 'warn' : 'muted'}
          >
            {record.freshnessDetail}
          </p>
        </div>

        {compare && (
          <div
            className="vr-compare-row"
            data-testid="v10-verification-compare-row"
            data-status={compare.status}
          >
            <span className="vr-pill vr-compare-pill" data-tone={compare.tone}>
              {compare.label}
            </span>
            <p
              className="vr-detail-line"
              data-tone={compare.tone === 'warn' ? 'warn' : 'muted'}
            >
              {compare.detail}
            </p>
          </div>
        )}

        {(record.fileCountLabel || record.harnessId) && (
          <div className="vr-meta-row">
            {record.fileCountLabel && <span>{record.fileCountLabel}</span>}
            {record.harnessId && <span>引擎：{record.harnessId}</span>}
          </div>
        )}
      </article>
    </li>
  );
}

export function VerificationRecords({
  verifications,
  loading = false,
  refreshing = false,
  error,
  onRefresh,
  refreshDisabled = false,
  onCompare,
  comparing = false,
  compareDisabled = false,
  compareResult = null,
  compareError = null,
  compareNotice = null,
  defaultExpandedOlder = false,
}: VerificationRecordsProps) {
  const headingId = useId();
  const olderListId = useId();
  const [showOlder, setShowOlder] = useState(defaultExpandedOlder);

  const records = normalizeVerificationList(verifications);
  const latest = records[0];
  const older = records.slice(1);
  const hasComparable = records.some(isComparableVerificationRecord);
  const reverifyCount = records.filter((item) => item.needsReverify).length;
  const olderReverifyCount = older.filter((item) => item.needsReverify).length;

  const activeCompareResult = compareResult && !compareResult.stale ? compareResult : null;
  const compareMap = buildCompareResultMap(activeCompareResult);
  const compareByOriginalIndex = new Map<number, NormalizedRowCompare>();
  let compareMatchCount = 0;
  let compareChangedCount = 0;
  let compareUnknownCount = 0;
  for (const rec of records) {
    const presented = resolveRowComparePresentation(rec, compareMap.get(rec.originalIndex));
    if (!presented) continue;
    compareByOriginalIndex.set(rec.originalIndex, presented);
    if (presented.status === 'match') compareMatchCount += 1;
    else if (presented.status === 'changed') compareChangedCount += 1;
    else compareUnknownCount += 1;
  }

  const olderCompareChangedCount = older.filter((item) => {
    if (item.needsReverify) return false;
    return compareByOriginalIndex.get(item.originalIndex)?.status === 'changed';
  }).length;
  const effectiveOlderAttentionCount = olderReverifyCount + olderCompareChangedCount;

  const compareTime = activeCompareResult ? formatCompareTimestamp(activeCompareResult.checkedAt) : null;
  const compareDegradation = activeCompareResult
    ? formatCompareWorkspaceDegradation(activeCompareResult.workspaceStatus)
    : null;
  const compareBtnDisabled = Boolean(
    compareDisabled || comparing || loading || Boolean(error) || !hasComparable,
  );

  return (
    <section
      className="panel-card vr-card"
      aria-labelledby={headingId}
      data-testid="v10-verification-records"
    >
      <style>{verificationCss}</style>

      <div className="vr-head">
        <div className="vr-head-title">
          <h3 id={headingId}>验证记录</h3>
          <span className="badge">{records.length} 条</span>
          {reverifyCount > 0 && (
            <span className="badge warn" data-testid="v10-verification-reverify-count">
              {reverifyCount} 项需重验
            </span>
          )}
        </div>
        {(onCompare || onRefresh) && (
          <div className="vr-head-actions">
            {onCompare && (
              <button
                type="button"
                className="vr-compare-btn"
                data-testid="v10-verification-compare-btn"
                aria-label="比对当前工作区（仅只读检查，不运行命令）"
                aria-busy={comparing || undefined}
                title={
                  hasComparable
                    ? '仅只读比对当前工作区输入与账本快照，不运行命令，不修改历史记录'
                    : '暂无包含完整前后快照且未过期的验证记录可比对'
                }
                disabled={compareBtnDisabled}
                onClick={onCompare}
              >
                <Icon name="search" size={12} />
                <span>{comparing ? '比对中…' : '比对当前工作区'}</span>
              </button>
            )}
            {onRefresh && (
              <button
                type="button"
                className="vr-refresh-btn"
                aria-label="刷新账本验证记录（仅读取账本，不运行命令）"
                title="仅重新读取任务账本记录，不运行命令，也不实时比对当前磁盘"
                disabled={refreshDisabled}
                onClick={onRefresh}
              >
                <Icon name="history" size={12} />
                <span>{refreshing ? '读取中…' : '刷新账本'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <p className="vr-boundary-note">
        {onCompare
          ? '仅读取会话账本中的历史记录，刷新不运行命令，也不做实时磁盘比对；点击“比对当前工作区”才执行一次只读磁盘核对，不改写旧记录。'
          : '仅读取会话账本中的历史记录，刷新不运行命令，也不做实时磁盘比对。'}
      </p>

      {comparing && (
        <p
          className="vr-compare-status"
          role="status"
          aria-live="polite"
          data-testid="v10-verification-compare-loading"
        >
          正在只读比对当前工作区，不运行命令…
        </p>
      )}

      {compareError && !comparing && (
        <p
          className="vr-compare-error"
          role="alert"
          data-testid="v10-verification-compare-error"
        >
          {compareError}
        </p>
      )}

      {compareNotice && !comparing && !compareError && (
        <p
          className="vr-compare-notice"
          role="status"
          aria-live="polite"
          data-testid="v10-verification-compare-notice"
        >
          {compareNotice}
        </p>
      )}

      {activeCompareResult && !comparing && (
        <div
          className="vr-compare-summary"
          role="status"
          aria-live="polite"
          data-testid="v10-verification-compare-summary"
        >
          <div className="vr-compare-summary-row">
            <span>
              比对时间：
              {compareTime?.isoTimestamp ? (
                <time className="vr-time" dateTime={compareTime.isoTimestamp}>
                  {compareTime.formattedTime}
                </time>
              ) : (
                <span className="vr-time">{compareTime?.formattedTime ?? '时间未知'}</span>
              )}
            </span>
            <span className="vr-compare-counts">
              {[
                compareMatchCount > 0 ? `${compareMatchCount} 项一致` : null,
                compareChangedCount > 0 ? `${compareChangedCount} 项需重验` : null,
                compareUnknownCount > 0 ? `${compareUnknownCount} 项无法确认` : null,
              ]
                .filter(Boolean)
                .join(' · ') || '无可比对项'}
            </span>
          </div>
          {compareDegradation && (
            <p className="vr-compare-degraded" data-testid="v10-verification-compare-degraded">
              {compareDegradation}
            </p>
          )}
        </div>
      )}

      {error ? (
        <p className="aside-note" role="alert">
          {error}
        </p>
      ) : loading ? (
        <p className="aside-note" role="status">
          正在读取验证记录…
        </p>
      ) : !latest ? (
        <p className="vr-empty">
          暂无验证记录。运行测试、构建或类型检查命令后会记入本会话账本。
        </p>
      ) : (
        <>
          <ol className="vr-list" aria-label="最新验证记录">
            <VerificationItem
              record={latest}
              compare={compareByOriginalIndex.get(latest.originalIndex) ?? null}
            />
          </ol>

          {older.length > 0 && (
            <div className="vr-older-wrap">
              <button
                type="button"
                className="vr-older-toggle"
                data-testid="v10-verification-older-toggle"
                aria-expanded={showOlder}
                aria-controls={olderListId}
                onClick={() => setShowOlder((open) => !open)}
              >
                <span>
                  {showOlder
                    ? `收起更早记录（${older.length} 条）`
                    : `展开更早记录（${older.length} 条${effectiveOlderAttentionCount > 0 ? ` · ${effectiveOlderAttentionCount} 项需重验` : ''}）`}
                </span>
                <Icon name={showOlder ? 'down' : 'chevron'} size={12} />
              </button>

              {showOlder && (
                <ol id={olderListId} className="vr-list" aria-label="更早验证记录">
                  {older.map((item) => (
                    <VerificationItem
                      key={item.key}
                      record={item}
                      compare={compareByOriginalIndex.get(item.originalIndex) ?? null}
                    />
                  ))}
                </ol>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
