import type { HarnessInfo } from '@harnessmate/protocol';
import { getCliEngineProfile } from './cli-engine-profiles';

type Status = Pick<HarnessInfo, 'health' | 'binaryPath'> & Partial<Pick<HarnessInfo, 'kind' | 'driverId' | 'id'>>;

export function canStartHarness(harness: Pick<HarnessInfo, 'health'> | null | undefined): boolean {
  return harness?.health === 'ready';
}

/** Describe the probe result, without inferring login or model access from a detected binary. */
export function describeHarnessAvailability(harness: Status): { label: string; hint: string } {
  const profile = getCliEngineProfile(harness);
  switch (harness.health) {
    case 'ready':
      return { label: '就绪', hint: '已通过引擎探测' };
    case 'unauthenticated':
      return {
        label: '需要登录',
        hint: profile?.loginHint ?? '完成对应 CLI 的登录或配置认证后，重新探测。',
      };
    case 'degraded':
      return { label: '探测异常', hint: '检查 CLI 是否能运行，再重新探测。' };
    case 'unavailable':
      return harness.binaryPath
        ? { label: '暂不可用', hint: '检查已检测到的 CLI 路径或引擎配置。' }
        : {
            label: '未检测到',
            hint: profile?.installHint ?? '安装 CLI，或指定已安装 CLI 的可执行路径。',
          };
  }
}
