import type { CanonicalEvent, Session } from './canonical.js';
import type { SendTurnRuntimeReceipt } from '@harnessmate/plugin-api';

// Trust the bound, live driver's signal. The catalog alone does not reflect AGY native lifecycle ownership.
export function steeringTarget(session: Session, chunks: readonly (readonly CanonicalEvent[])[]): string | undefined {
  if (session.status !== 'running' || session.pendingApprovalCount || session.importMode === 'mirror') return;
  for (let i = chunks.length - 1; i >= 0; i--) {
    const chunk = chunks[i]!;
    for (let j = chunk.length - 1; j >= 0; j--) {
      const event = chunk[j]!;
      if (event.sessionId !== session.id) continue;
      if (event.type === 'turn.started') {
        return event.payload.supportsActiveSteering === true && event.payload.harnessId === session.harnessId
          ? event.turnId ?? undefined : undefined;
      }
      if (['turn.completed', 'turn.failed', 'turn.cancelled'].includes(event.type)) return;
      if (event.type === 'message.user' && !event.payload.steered) return;
    }
  }
}

export class FinalSendError extends Error {}

export function checkSendReceipt(receipt: Partial<SendTurnRuntimeReceipt> | undefined) {
  if (receipt?.steerStatus === 'pending' || receipt?.status === 'unknown' || receipt?.steerStatus === 'unknown') {
    throw new Error('结果尚未确认，请先核对会话记录。相同请求不会重复提交。');
  }
  if (receipt?.status === 'failed' || receipt?.status === 'cancelled') {
    throw new FinalSendError(receipt.status === 'cancelled' ? '本轮已取消，草稿已保留' : '执行失败，草稿已保留');
  }
}
