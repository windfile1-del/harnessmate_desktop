import type { HarnessInfo } from '@harnessmate/protocol';

export interface V10CliEngineConfigField {
  key:
    | 'apiBaseUrl'
    | 'authToken'
    | 'model'
    | 'binaryPath'
    | 'homeDir'
    | 'profile'
    | 'patchPaths'
    | 'transport'
    | 'acpFlagMode'
    | 'defaultModel'
    | 'configFile'
    | 'configDir'
    | 'provider'
    | 'agentEngine'
    | 'agentName';
  label: string;
  kind: 'text' | 'password' | 'select' | 'lines';
  placeholder?: string;
  options?: readonly { value: string; label: string }[];
}

export interface V10CliEngineProfile {
  kind: string;
  displayNameFallback: string;
  v10Icon: string;
  toneClass: string;
  cliCommand: string;
  protocolSummary: string;
  installHint: string;
  loginHint: string;
  configHint: string;
  configFields: readonly V10CliEngineConfigField[];
}

const PROFILES: Record<string, V10CliEngineProfile> = {
  hm: {
    kind: 'hm',
    displayNameFallback: 'HarnessMate CLI',
    v10Icon: 'terminal',
    toneClass: 'hm',
    cliCommand: 'hm worker --stdio',
    protocolSummary: 'HarnessMate CLI · JSON-RPC stdio',
    installHint: '使用随插件提供的本地进程，无需另行安装命令行工具。',
    loginHint: '需要密钥时，在启动服务前设置 HM_BASE_URL 与 HM_API_KEY。',
    configHint: '使用支持工具调用的模型。密钥仅发送给与 HM_BASE_URL 一致的端点，请勿在地址中填写密钥。保存后只检查本地配置。',
    configFields: [
      { key: 'apiBaseUrl', label: '兼容 API 地址', kind: 'text', placeholder: '例如 http://127.0.0.1:11434/v1，留空使用 HM_BASE_URL' },
      { key: 'model', label: '模型 ID', kind: 'text', placeholder: '留空使用 HM_MODEL' },
    ],
  },
  deepseekharness: {
    kind: 'deepseekharness',
    displayNameFallback: 'DeepSeek Harness',
    v10Icon: 'wave',
    toneClass: 'deepseekharness',
    cliCommand: 'dsh --profile acp',
    protocolSummary: 'Agent Client Protocol v1 (dsh --profile acp)',
    installHint: '可通过 npm i -g @deepseek-ai/dsh 安装，或在下方指定本机 dsh 可执行路径。',
    loginHint: '上游 dsh --profile acp 未暴露 ACP authMethods / 浏览器登录入口：如需使用 deepseek-account 账号登录，请先运行 dsh web（Settings → Account）或在 DSH Desktop 中使用同一 DSH_HOME 目录完成登录（注意 DSH_HOME 环境变量会覆盖默认 ~/.dsh）；若使用 API Key 模式，可在下方直接配置 DEEPSEEK_BASE_URL 与 DEEPSEEK_API_KEY。',
    configHint: '支持自定义 profile（默认 acp）、DSH_HOME 独立目录（注意 DSH_HOME 环境变量会覆盖 ~/.dsh）、额外 --patch 配置文件，以及 API 模式的 DEEPSEEK_BASE_URL 与 DEEPSEEK_API_KEY（密钥仅安全保存，绝不回显明文）。',
    configFields: [
      { key: 'binaryPath', label: 'dsh 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 dsh' },
      { key: 'profile', label: 'DSH Profile', kind: 'text', placeholder: '默认 acp' },
      { key: 'homeDir', label: 'DSH_HOME 目录', kind: 'text', placeholder: '可选：独立的 DSH_HOME 配置根目录（留空遵循环境变量或 ~/.dsh）' },
      { key: 'apiBaseUrl', label: 'API 地址 (DEEPSEEK_BASE_URL)', kind: 'text', placeholder: '可选：例如 https://api.deepseek.com，留空使用默认或环境变量' },
      { key: 'authToken', label: 'API Key (DEEPSEEK_API_KEY)', kind: 'password', placeholder: '可选：填入 DEEPSEEK_API_KEY（安全保存，不回显明文）' },
      { key: 'patchPaths', label: '额外 --patch 路径（每行一个）', kind: 'lines', placeholder: '例如：D:/configs/dsh-extra.yml' },
    ],
  },
  zcode: {
    kind: 'zcode',
    displayNameFallback: 'ZCode',
    v10Icon: 'terminal',
    toneClass: 'zcode',
    cliCommand: 'zcode-acp-server / zcode app-server --stdio',
    protocolSummary: 'ZCode ACP / App-Server Stdio',
    installHint: '可安装 ZCode 桌面端（zcode.z.ai）、zcode CLI 或 npm i -g zcode-acp-server，或在下方指定路径。',
    loginHint: '请先在 ZCode 桌面端完成登录（~/.zcode/v2/config.json）或配置 API Key，再重新检测。',
    configHint: 'auto 模式优先探测 zcode-acp-server，否则自动回退到 zcode CLI 或桌面端内置 zcode.cjs。',
    configFields: [
      { key: 'binaryPath', label: 'ZCode 可执行路径', kind: 'text', placeholder: '留空自动探测 zcode-acp-server / zcode / zcode.cjs' },
      {
        key: 'transport',
        label: '连接协议模式',
        kind: 'select',
        options: [
          { value: 'auto', label: '自动探测（优先 ACP，回退 App-Server）' },
          { value: 'acp', label: 'ACP 协议（zcode-acp-server）' },
          { value: 'app-server', label: '原生 App-Server（zcode app-server --stdio）' },
        ],
      },
      { key: 'homeDir', label: 'ZCODE_HOME 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.zcode 目录' },
    ],
  },
  kimicode: {
    kind: 'kimicode',
    displayNameFallback: 'Kimi Code',
    v10Icon: 'moon',
    toneClass: 'kimicode',
    cliCommand: 'kimi acp',
    protocolSummary: 'Agent Client Protocol v1 (kimi acp)',
    installHint: '可通过 Kimi Code 官方脚本安装（kimi / kimi-cli），或在下方指定可执行路径。',
    loginHint: '请在终端运行 kimi login 完成设备码认证后，再回到此处重新检测。',
    configHint: '自动读取 KIMI_HOME / ~/.kimi/config.toml 中的模型配置。',
    configFields: [
      { key: 'binaryPath', label: 'kimi 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 kimi / kimi-cli' },
      { key: 'homeDir', label: 'KIMI_HOME 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.kimi 配置目录' },
    ],
  },
  codebuddy: {
    kind: 'codebuddy',
    displayNameFallback: 'CodeBuddy',
    v10Icon: 'nodes',
    toneClass: 'codebuddy',
    cliCommand: 'codebuddy --acp',
    protocolSummary: 'Agent Client Protocol v1 (codebuddy --acp)',
    installHint: '可通过 npm i -g @tencent-ai/codebuddy-code 安装，或在下方指定 codebuddy 可执行路径。',
    loginHint: '请先在终端完成 codebuddy 登录认证，再回到此处重新检测。',
    configHint: '支持驼峰权限模式（acceptEdits / plan / dontAsk）并自动读取 ~/.codebuddy/models.json。',
    configFields: [
      { key: 'binaryPath', label: 'codebuddy 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 codebuddy' },
      { key: 'homeDir', label: 'CODEBUDDY_CONFIG_DIR 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.codebuddy 配置目录' },
    ],
  },
  codex: {
    kind: 'codex',
    displayNameFallback: 'Codex',
    v10Icon: 'terminal',
    toneClass: 'codex',
    cliCommand: 'codex app-server',
    protocolSummary: 'Codex App-Server JSON-RPC 2.0',
    installHint: '请在本机安装 Codex CLI 并确保 PATH 可访问，或在实例配置中指定路径。',
    loginHint: '请在终端运行 codex login 完成登录，再重新检测。',
    configHint: '支持多账号实例、动态模型目录与原生审批流。',
    configFields: [],
  },
  claude: {
    kind: 'claude',
    displayNameFallback: 'Claude Code',
    v10Icon: 'sun',
    toneClass: 'claude',
    cliCommand: 'claude',
    protocolSummary: 'Claude Code stream-json',
    installHint: '请在本机安装 Claude Code CLI 并确保 PATH 可访问，或在实例配置中指定路径。',
    loginHint: '请在终端启动 claude 完成认证，再重新检测。',
    configHint: '自动读取 settings.json 模型目录。',
    configFields: [],
  },
  agy: {
    kind: 'agy',
    displayNameFallback: 'Antigravity (AGY)',
    v10Icon: 'spark',
    toneClass: 'agy',
    cliCommand: 'agy acp',
    protocolSummary: 'Antigravity Native ACP',
    installHint: '请在本机安装 agy CLI 或在实例配置中指定路径。',
    loginHint: '请使用 AGY 工作台或 agy CLI 完成登录。',
    configHint: '支持多账号 Profile 与原生工作流观测。',
    configFields: [],
  },
  gemini: {
    kind: 'gemini',
    displayNameFallback: 'Gemini CLI',
    v10Icon: 'spark',
    toneClass: 'gemini',
    cliCommand: 'gemini --acp',
    protocolSummary: 'Agent Client Protocol v1 (gemini --acp)',
    installHint: '可通过 npm i -g @google/gemini-cli 安装，或在下方指定本机 gemini 可执行路径。',
    loginHint: '请在终端运行 gemini 完成 Google 账号登录或配置 GEMINI_API_KEY 后，再重新检测。',
    configHint: '默认使用 --acp（旧版可切至 --experimental-acp），并自动读取 ~/.gemini/settings.json 模型与认证配置。',
    configFields: [
      { key: 'binaryPath', label: 'gemini 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 gemini' },
      {
        key: 'acpFlagMode',
        label: 'ACP 启动参数',
        kind: 'select',
        options: [
          { value: 'acp', label: '标准 --acp（推荐）' },
          { value: 'experimental-acp', label: '兼容旧版 --experimental-acp' },
        ],
      },
      { key: 'defaultModel', label: '启动默认模型 (--model)', kind: 'text', placeholder: '可选：例如 gemini-2.5-pro' },
      { key: 'homeDir', label: 'GEMINI_CLI_HOME 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.gemini 配置目录' },
    ],
  },
  opencode: {
    kind: 'opencode',
    displayNameFallback: 'OpenCode',
    v10Icon: 'terminal',
    toneClass: 'opencode',
    cliCommand: 'opencode acp',
    protocolSummary: 'Agent Client Protocol v1 (opencode acp)',
    installHint: '可通过 npm i -g opencode-ai 或官方脚本安装 opencode，或在下方指定可执行路径。',
    loginHint: '请先在终端运行 opencode auth login 或在 opencode.json 中配置提供方密钥，再重新检测。',
    configHint: '自动解析 opencode.json / opencode.jsonc（支持 JSONC 注释）中的全局模型与多提供方模型目录。',
    configFields: [
      { key: 'binaryPath', label: 'opencode 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 opencode' },
      { key: 'configFile', label: 'OPENCODE_CONFIG 文件路径', kind: 'text', placeholder: '可选：指定自定义 opencode.json 路径' },
      { key: 'configDir', label: 'OPENCODE_CONFIG_DIR 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.config/opencode 目录' },
    ],
  },
  qwen: {
    kind: 'qwen',
    displayNameFallback: 'Qwen Code',
    v10Icon: 'focus',
    toneClass: 'qwen',
    cliCommand: 'qwen --acp',
    protocolSummary: 'Agent Client Protocol v1 (qwen --acp)',
    installHint: '可通过 npm i -g @qwen-code/qwen-code 安装，或在下方指定本机 qwen 可执行路径。',
    loginHint: '请在终端运行 qwen 完成通义千问登录或在 ~/.qwen/settings.json 配置 OpenAI 兼容密钥后重新检测。',
    configHint: '支持 --acp 与旧版 --experimental-acp，并自动读取 ~/.qwen/settings.json 中的 modelProviders 列表。',
    configFields: [
      { key: 'binaryPath', label: 'qwen 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 qwen' },
      {
        key: 'acpFlagMode',
        label: 'ACP 启动参数',
        kind: 'select',
        options: [
          { value: 'acp', label: '标准 --acp（推荐）' },
          { value: 'experimental-acp', label: '兼容旧版 --experimental-acp' },
        ],
      },
      { key: 'defaultModel', label: '启动默认模型 (--model)', kind: 'text', placeholder: '可选：例如 qwen3-coder-plus' },
      { key: 'homeDir', label: 'QWEN_HOME 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.qwen 配置目录' },
    ],
  },
  copilot: {
    kind: 'copilot',
    displayNameFallback: 'GitHub Copilot CLI',
    v10Icon: 'git',
    toneClass: 'copilot',
    cliCommand: 'copilot --acp --stdio',
    protocolSummary: 'Agent Client Protocol v1 (copilot --acp --stdio)',
    installHint: '可通过 npm i -g @github/copilot 安装 GitHub Copilot CLI，或在下方指定可执行路径。',
    loginHint: '请在终端运行 copilot 完成 GitHub 登录，或通过 ~/.copilot/providers.json 配置 BYOK 提供方后再重新检测。',
    configHint: '支持 GitHub Copilot 账号与 BYOK providers.json 模型目录，自动读取 ~/.copilot/ 配置。',
    configFields: [
      { key: 'binaryPath', label: 'copilot 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 copilot' },
      { key: 'defaultModel', label: '启动默认模型 (--model)', kind: 'text', placeholder: '可选：例如 claude-sonnet-4.5 / gpt-5' },
      { key: 'homeDir', label: 'COPILOT_HOME 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.copilot 配置目录' },
    ],
  },
  goose: {
    kind: 'goose',
    displayNameFallback: 'Goose',
    v10Icon: 'stack',
    toneClass: 'goose',
    cliCommand: 'goose acp',
    protocolSummary: 'Agent Client Protocol v1 (goose acp)',
    installHint: '可通过 Block Goose 官方脚本或 Homebrew 安装 goose CLI，或在下方指定可执行路径。',
    loginHint: '请在终端运行 goose configure 完成模型提供方与凭据配置后，再重新检测。',
    configHint: '自动读取 ~/.config/goose/config.yaml 中的 GOOSE_PROVIDER 与 GOOSE_MODEL，支持按实例覆写环境变量。',
    configFields: [
      { key: 'binaryPath', label: 'goose 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 goose' },
      { key: 'provider', label: '默认提供方 (GOOSE_PROVIDER)', kind: 'text', placeholder: '可选：例如 anthropic / openai / ollama' },
      { key: 'defaultModel', label: '默认模型 (GOOSE_MODEL)', kind: 'text', placeholder: '可选：例如 claude-sonnet-4-5' },
      { key: 'configDir', label: 'GOOSE_CONFIG_DIR 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.config/goose 配置目录' },
    ],
  },
  kiro: {
    kind: 'kiro',
    displayNameFallback: 'Kiro CLI',
    v10Icon: 'nodes',
    toneClass: 'kiro',
    cliCommand: 'kiro-cli acp',
    protocolSummary: 'Agent Client Protocol v1 (kiro-cli acp)',
    installHint: '请从 kiro.dev 安装 Kiro CLI (kiro-cli)，或在下方指定本机可执行路径。',
    loginHint: '请在终端运行 kiro-cli login 完成账号认证后，再回到此处重新检测。',
    configHint: '支持指定 --agent-engine (v3/v2) 与自定义 --agent 档案，并自动读取 ~/.kiro/ 配置与 Agent 模型。',
    configFields: [
      { key: 'binaryPath', label: 'kiro-cli 可执行路径', kind: 'text', placeholder: '留空自动从 PATH 查找 kiro-cli' },
      {
        key: 'agentEngine',
        label: 'Agent 引擎版本',
        kind: 'select',
        options: [
          { value: 'auto', label: '默认（由 Kiro CLI 决定）' },
          { value: 'v3', label: 'V3 引擎 (--agent-engine v3)' },
          { value: 'v2', label: 'V2 引擎 (--agent-engine v2)' },
        ],
      },
      { key: 'agentName', label: '自定义 Agent 档案 (--agent)', kind: 'text', placeholder: '可选：例如 my-architect-agent' },
      { key: 'homeDir', label: 'KIRO_HOME 目录', kind: 'text', placeholder: '可选：覆盖默认 ~/.kiro 配置目录' },
    ],
  },
};

function normalizeKind(kind?: string | null, id?: string | null): string {
  const k = (kind ?? '').trim().toLowerCase();
  if (k && PROFILES[k]) return k;
  if (k === 'deepseek') return 'deepseekharness';
  const i = (id ?? '').trim().toLowerCase();
  if (/^(?:deepseekharness|deepseek|dsh)(?:[-_:.]|$)/.test(i)) return 'deepseekharness';
  if (/^(?:zcode)(?:[-_:.]|$)/.test(i)) return 'zcode';
  if (/^(?:kimicode|kimi)(?:[-_:.]|$)/.test(i)) return 'kimicode';
  if (/^(?:codebuddy)(?:[-_:.]|$)/.test(i)) return 'codebuddy';
  if (/^(?:gemini)(?:[-_:.]|$)/.test(i)) return 'gemini';
  if (/^(?:opencode)(?:[-_:.]|$)/.test(i)) return 'opencode';
  if (/^(?:qwen)(?:[-_:.]|$)/.test(i)) return 'qwen';
  if (/^(?:copilot)(?:[-_:.]|$)/.test(i)) return 'copilot';
  if (/^(?:goose)(?:[-_:.]|$)/.test(i)) return 'goose';
  if (/^(?:kiro)(?:[-_:.]|$)/.test(i)) return 'kiro';
  return k || 'acp';
}

export function getCliEngineProfile(
  target?: Pick<HarnessInfo, 'kind' | 'id' | 'driverId'> | { kind?: string | null; id?: string | null; driverId?: string | null } | null,
): V10CliEngineProfile | undefined {
  if (!target) return undefined;
  return PROFILES[normalizeKind(target.driverId ?? target.kind, target.id)];
}

export function getCliEngineVisual(
  kind?: string | null,
  id?: string | null,
): { icon: string; toneClass: string; displayNameFallback: string } {
  const key = normalizeKind(kind, id);
  const profile = PROFILES[key];
  if (profile) {
    return {
      icon: profile.v10Icon,
      toneClass: profile.toneClass,
      displayNameFallback: profile.displayNameFallback,
    };
  }
  return {
    icon: 'terminal',
    toneClass: key || 'acp',
    displayNameFallback: kind?.trim() || '自定义引擎',
  };
}

export function formatCliModelFallbackLabel(modelId: string | null | undefined): string {
  const raw = (modelId ?? '').trim();
  if (!raw) return 'CLI 默认模型';
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[1] === 'string' && parsed[1].trim()) {
        return parsed[1].trim();
      }
    } catch {
      // fall through
    }
  }
  return raw;
}

export function ready(h: Pick<HarnessInfo, 'health'>): boolean {
  return h.health === 'ready';
}

export function engineIcon(h: Pick<HarnessInfo, 'kind' | 'id'>): string {
  return getCliEngineVisual(h.kind, h.id).icon;
}

export function engineTone(h: Pick<HarnessInfo, 'kind' | 'id'>): string {
  return getCliEngineVisual(h.kind, h.id).toneClass;
}

export function engineStatus(h: Pick<HarnessInfo, 'health' | 'binaryPath'>): string {
  switch (h.health) {
    case 'ready':
      return '就绪';
    case 'unauthenticated':
      return '需要登录';
    case 'degraded':
      return '探测异常';
    case 'unavailable':
      return h.binaryPath ? '暂不可用' : '未检测到 CLI';
  }
}
