import type { HarnessCommandInfo, HarnessKind, Session } from '@harnessmate/protocol';
import { inspectAgyCommand } from '../harnesses/agy-commands.js';
import { AgyAdapter } from '../harnesses/agy/agy-driver.js';
import type { AgyLaunchContext } from '../harnesses/agy/agy-launch-context.js';
import { AGY_QUOTA_UNAVAILABLE_MESSAGE } from '../harnesses/agy/agy-usage.js';
import { execCliQuick, resolveBinary } from '../harnesses/process.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import type { HarnessAdapter, NativeSkill } from '../harnesses/types.js';
import type { UsageService } from './usage-service.js';

export type NativeCommandsService = { list: typeof listHarnessCommands; tools: HarnessCommandTools };

export function listHarnessCommands(
  kind: HarnessKind,
  agyDesktop: boolean,
  adapter?: HarnessAdapter,
): HarnessCommandInfo[] {
  if (adapter?.supportedCommands && adapter.supportedCommands.length > 0) {
    return adapter.supportedCommands
      .filter((cmd) => !(agyDesktop && ['compact', 'goal', 'plugin', 'skills', 'skill'].includes(cmd.command)))
      .map((cmd) => ({
        command: cmd.command,
        description: cmd.description,
        ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
        supported: cmd.supported,
        ...(cmd.reason ? { reason: cmd.reason } : {}),
        source: cmd.source ?? 'driver',
      }));
  }
  if (kind !== 'codex' && kind !== 'claude' && kind !== 'agy') {
    if (!adapter) return [];
    const commands: HarnessCommandInfo[] = [
      {
        command: 'model',
        description: '查看列表或切换当前会话的模型',
        argumentHint: '[模型 ID | default]',
        supported: true,
        source: 'driver',
      },
      {
        command: 'plan',
        description: '进入计划模式，或用 off 退出',
        argumentHint: '[任务 | off]',
        supported: adapter.capabilities.permissionModes.includes('plan'),
        ...(!adapter.capabilities.permissionModes.includes('plan')
          ? { reason: `驱动 ${adapter.id} 未声明 plan 权限模式` }
          : {}),
        source: 'driver',
      },
    ];
    if (adapter.capabilitiesV2?.supportsUsageLimits) {
      commands.push({
        command: 'usage',
        description: '查看底层 CLI 提供的用量或额度',
        supported: true,
        source: 'driver',
      });
    }
    return commands;
  }
  const commands: HarnessCommandInfo[] = [
    { command: 'model', description: '查看列表或切换当前会话的模型', argumentHint: '[模型 ID | default]', supported: true, source: 'builtin' },
    { command: 'plan', description: '进入计划模式，或用 off 退出', argumentHint: '[任务 | off]', supported: true, source: 'builtin' },
    { command: 'usage', description: kind === 'agy' ? '查看 AGY 额度查询说明（本地统计见用量看板）' : '查看底层 CLI 提供的用量或额度', supported: true, source: 'builtin' },
  ];
  if (!agyDesktop) {
    commands.push(
      { command: 'compact', description: '压缩原生会话的模型上下文',
        ...(kind === 'claude' ? { argumentHint: '[摘要重点]' } : {}), supported: true, source: 'builtin' },
      { command: 'goal', description: '查看或设置原生目标',
        argumentHint: kind === 'agy' ? '<目标>' : '[目标 | status | pause | resume | clear]', supported: true, source: 'builtin' },
      { command: 'plugin', description: '列出或安装底层 CLI 插件',
        argumentHint: kind === 'claude' ? '[list | install ID | reload]' : '[list | install ID]', supported: true, source: 'builtin' },
      { command: 'skills', description: '列出此工作区可调用的原生技能', supported: true, source: 'builtin' },
      { command: 'skill', description: '调用指定技能', argumentHint: '<名称> [参数]', supported: true, source: 'builtin' },
    );
  }
  return commands;
}

export class HarnessCommandTools {
  constructor(
    private readonly getUsageService: (session: Session) => Pick<UsageService, 'collectInstanceUsage'> | undefined,
    private readonly binaryOverrides: Record<string, string>,
    private readonly registry?: HarnessRegistry,
    private readonly resolveScopedAdapter?: (session: Session) => HarnessAdapter,
  ) {}

  private async resolveAgyLaunchContext(harnessId?: string): Promise<AgyLaunchContext | undefined> {
    const requested = harnessId?.trim();
    const targetId = requested || 'agy';
    const adapter = this.registry?.get(targetId);
    if (adapter instanceof AgyAdapter) {
      return adapter.getLaunchContext();
    }
    if (requested && this.registry) {
      throw new Error(`未找到 AGY Profile 实例 "${requested}"，拒绝回落到默认账号`);
    }
    return undefined;
  }

  async getUsage(session: Session): Promise<string> {
    if (session.harnessKind === 'agy') {
      return AGY_QUOTA_UNAVAILABLE_MESSAGE;
    }
    const service = this.getUsageService(session);
    if (!service) throw new Error('额度服务已停用');
    const usage = await service.collectInstanceUsage(session.harnessId);
    const windows = usage.rateLimits.map((item) =>
      `${item.label} · 剩余 ${(100 - item.usedPercent).toFixed(1)}%` +
      (item.resetsAt ? ` · ${new Date(item.resetsAt).toLocaleString()} 重置` : ''));
    return [...windows, ...(windows.length ? [] : [`${usage.displayName} 未返回订阅额度`]),
      `HarnessMate 已记录 ${usage.localInputTokens} 输入 / ${usage.localOutputTokens} 输出 tokens`,
      ...(usage.error ? [usage.error] : []),
    ].join('\n');
  }

  async listAgySkills(cwd: string, harnessId?: string): Promise<NativeSkill[]> {
    const launchContext = await this.resolveAgyLaunchContext(harnessId);
    const binary = await this.getBinary('agy', launchContext?.binaryPath);
    const data = (await inspectAgyCommand(binary, cwd, '/skills', {
      launchContext,
    })) as { skills?: NativeSkill[] };
    return data?.skills ?? [];
  }

  async listAgySkillsForSession(session: Session): Promise<NativeSkill[]> {
    return this.listAgySkills(session.cwd, session.harnessId);
  }

  async runPluginCommand(session: Session, arg: string): Promise<string> {
    const kind = session.harnessKind;
    const [verb, target, ...extra] = arg.split(/\s+/);
    let args: string[];
    if (!arg || arg === 'list') {
      args = ['plugin', 'list', '--json'];
    } else if (verb === 'install' && target && !extra.length && /^[a-z0-9][a-z0-9_.-]*(@[a-z0-9][a-z0-9_.-]*)?$/i.test(target)) {
      args = ['plugin', kind === 'codex' ? 'add' : 'install', target];
    } else {
      throw new Error('用法 /plugin list 或 /plugin install <插件[@市场]>');
    }
    if (kind === 'codex') {
      const adapter = this.resolveScopedAdapter ? this.resolveScopedAdapter(session) : this.registry?.get(session.harnessId);
      if (!adapter?.runPluginCli) throw new Error('当前 Codex 实例未提供插件命令');
      return adapter.runPluginCli(session.cwd, args);
    }
    if (kind === 'agy') {
      const launchContext = await this.resolveAgyLaunchContext(session.harnessId);
      const executable = await this.getBinary('agy', launchContext?.binaryPath);
      const cliArgs = launchContext ? launchContext.buildCliArgs(args) : args;
      const { env, unsetEnv } = launchContext ? launchContext.buildEnv() : { env: undefined, unsetEnv: undefined };
      const result = await execCliQuick(executable, cliArgs, 60_000, { cwd: session.cwd, env, unsetEnv });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || '插件命令执行失败');
      return result.stdout.trim() || result.stderr.trim() || '插件命令完成';
    }
    const executable = await this.getBinary(kind);
    const result = await execCliQuick(executable, args, 60_000, { cwd: session.cwd });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || '插件命令执行失败');
    return result.stdout.trim() || result.stderr.trim() || '插件命令完成';
  }

  private async getBinary(kind: string, overridePath?: string): Promise<string> {
    const binary = await resolveBinary(kind, overridePath ?? this.binaryOverrides[kind]);
    if (!binary) throw new Error(`未找到 ${kind} CLI`);
    return binary;
  }
}
