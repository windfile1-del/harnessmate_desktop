# HM CLI 首版开发约定

本页定义[调研方案](harnessmate-cli-research.md)的首个可运行版本，供各开发会话对接。表中内容是目标，实际交付以测试结果为准。

## 交付顺序

| 工作包 | 代码范围 | 交付给下一组的内容 |
| --- | --- | --- |
| A 模型循环 | `packages/hm-cli/src/engine.mjs` 与对应测试 | 单一入口 runAgent，支持脚本化离线模型与 OpenAI 兼容端点 |
| B 工具和会话 | `packages/hm-cli/src/tools.mjs`、`session.mjs`、`cli.mjs`、包清单与测试 | 独立命令行和 stdio worker 共用执行器与事件 |
| C 桌面驱动 | `packages/daemon`、`plugins/bundled/core.harness.hm` 和构建脚本 | 可启停的平级驱动、随包 worker、审批和中断 |
| D 工作台 | `packages/web/src/plugins/v10-html-native` 与对应测试 | 选择引擎、调整单轮步数、工具输出、审批、失败重试 |
| 集成验收 | 主会话 | 核对实际差异，运行离线模型、桌面驱动与 V10 的贯通测试，记录未验证项 |

已有工作区包含未提交的交接与编排修改。各组保留这些修改。共享写入按组串行。隔离分支需要重新核对主工作区中尚未提交的接口差异。

## A 与 B 的接口

使用 Node 22 原生 ESM。模型层只调用下列回调，不直接访问文件、启动命令或给自己批准权限。

```ts
type ToolRequest = { id: string; name: string; args: Record<string, unknown> };
type Message = Record<string, unknown>;
type Usage = { inputTokens: number; outputTokens: number; cachedTokens: number };
declare function runAgent(input: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: Message[];
  tools: Record<string, unknown>[];
  execute(request: ToolRequest): Promise<string>;
  signal: AbortSignal;
  maxSteps: number;
  onText(delta: string): void;
  onUsage(usage: Usage): void;
}): Promise<{ text: string; messages: Message[] }>;
```

- baseUrl 为 API 根路径，通常以 /v1 结尾。只向明确配置的地址发起请求，禁止跟随重定向转发凭据。只允许 HTTPS 或本机回环 HTTP。错误只返回分类和安全摘要。
- 每次模型请求占一步，默认 12 步，可取 1 至 40 的整数。超过上限停止发新请求。输入中的工具定义和返回的消息沿用 chat completions 结构。保留 assistant 的工具请求与对应 tool 消息配对。
- 流式工具调用按 index 拼接，在完成标记和参数校验之前不得执行。同一响应里先验证整组再串行执行。缺少调用 ID、重复 ID、参数不是对象、断流和取消均不得启动残缺动作。
- 工具请求 ID 仅用于模型消息匹配。执行器另外生成本地操作 ID，关联本轮、审批、工具输出与结果，不能把模型给出的编号作为授权。

## B 与 C 的接口

桌面驱动启动受信任的随包 worker。JSON-RPC 2.0 按行使用 stdin 和 stdout，诊断使用 stderr。每条连接只服务一个会话，同一时刻最多一个活动轮次。

| 方向 | 方法 | 约定 |
| --- | --- | --- |
| 驱动 → worker | `initialize` | 提交协议版本 1、工作目录、端点、模型、权限，返回协议版本和原生会话 ID。凭据单独注入，不能出现在命令行、历史和诊断 |
| 驱动 → worker | `turn/start` | 输入 turnId、text、model、permissionMode、maxSteps。接受后立即回传 turnId，不能等到审批或轮次结束才回执 |
| worker → 驱动 | `event` | params 沿用 [NormalizedAdapterEvent](../packages/daemon/src/harnesses/types.ts)。按当前 turnId 校验、丢弃过期事件、同一轮只允许一次终态 |
| 驱动 → worker | `approval/resolve` | 输入 nativeRequestId、decision。只接受本连接当前待审的 allow_once 或 deny。失效、重复、错轮决策一律拒绝 |
| 驱动 → worker | `turn/cancel` | 按 turnId 取消模型请求、撤销待审、停止排队动作并尝试终止活动命令。未确认的进程保留未知状态 |

复用 [StdioJsonRpcClient](../packages/daemon/src/harnesses/jsonrpc.ts) 和 [驱动工厂](../packages/daemon/src/plugins/harness-driver-factory.ts)。驱动标识 hm，插件标识 core.harness.hm。握手失败、进程退出、插件停用都要清理句柄。处于活动轮次时必须通知运行插件结算。

交接走 [dispatchTurn](../packages/daemon/src/core/outbound-gate.ts) 的 prompt_envelope 分支。单独标注历史资料与新输入，向 onDispatch 报告实际使用的交接正文。通道应答后才返回 driverUsed。不得使用其他驱动的通道名称。未实现持久恢复前，声明 sessionResume 为 false，要求强制原生恢复时明确报错。

## C 与 D 的接口

驱动通过 capabilitiesV2.optionDescriptors 声明数值参数 maxSteps。V10 按描述符渲染、校验、附加 turnOptions，并计入请求重试指纹。旧驱动无参数时保持原发送体。切换会话或引擎时不得携带其他实例的草稿参数。配置端点和模型使用实例设置，首版密钥仅从明确配置的进程环境读取。

plan 模式仅内置只读工具。manual 模式的编辑和命令须逐次审批。其他权限值不允许放大权限。文件操作限制于工作区，拒绝链接越界、敏感路径以及批准后目标已变化的请求。命令明确展示工作目录和完整参数，不继承模型凭据。通用命令并不天然受文件工具的范围约束。

## 集成门槛

1. 用本地模拟接口按顺序返回读文件、编辑、测试命令、最终答复。检查 V10 时间线和真实文件，拒绝审批时文件不变。
2. 在 SSE 工具参数中途切断连接，断言执行次数为零。取消待审操作，迟到的允许决定不能写盘。
3. 测试命令退出码 1 时展示失败。没有报告时仅报告进程结果，不宣称测试用例通过。
4. 终止 worker 后无悬挂轮次。再次发送不自动重放之前的写入或命令。需要持久的操作登记才能宣称支持崩溃恢复。
5. 关闭驱动后可查看已有记录，其他引擎继续可用。构建产物需含 worker，内核审计无新增业务代码。真实端点、安装包和 Windows 实机体验分别记录。
