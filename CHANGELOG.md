# Changelog

## 0.10.0 (2026-11-27)

基于上游 0.9.0。新增「飞书远程审批」与「问答双通道」，全部改动已回移植到
TypeScript 源码并通过 `tsc` 编译；行为在真机（Redmi M2007J17C / MIUI，
DSH-GO + DSH 0.2.2-rc.1）端到端验证。

### 新增

- **工具权限审批转飞书（`approvals: true`）**：新增 `src/approval-bridge.ts`。
  飞书会话的提权审批（`approval/request`）以交互卡片发到飞书，点「允许这一次」
  = `allowed-once`、点「拒绝」= `rejected`；卡片发送失败时降级为文本提示，
  回复「允许/拒绝」等关键词同样生效；按钮 value 带一次性 rid，防重复点击。
- **飞书优先 + 限时交接（`approvalHandoffMs`，默认 60000）**：飞书卡片先答；
  限时内未答则飞书卡定型收场、请求交回 GUI/手机弹窗正常弹出。
  背景：dsh-go app 退后台且手机操控通道就绪时，原生手机弹窗 30s 无人应答即
  `timeout→rejected`（dsh-go `notify_state.dart` / `phone_channel.dart`），且该
  答案经远端投影与本地 waterfall 并行生效；若并行竞速会把它当有效回答而作废
  飞书卡片（人不在手机边就永远批不了）。限时交接兼顾远程可批与超时后手机端
  正常审批。注意交接后手机弹窗仍按其 30s 规则自动拒，远程窗口即飞书这段限时。
- **问答双通道**：`defineFeishuAskTool` 新增可选 `guiAsk` 通道（inbound 以
  `scopeTarget` 手动派发 `user-questions/request` waterfall），飞书选择卡与
  DSH-go 提问卡同时出现，任一边先答立即生效、另一边卡片定型收场
  （`QuestionOutcome` 新增 `superseded`）。问答通道无 app 自动拒问题
  （review 类弹窗 timeout 不答），故可安全并行。
- **审批 ↔ 流式转发协调**：审批发起时收尾当前打字机卡（定格「等你授权」），
  审批结束后立即开新占位卡续流，避免 cardkit 服务端 ~10 分钟流式硬限
  （与 2026-09-03「选择后断流」修复同机制）。
- 配置项：`approvals`、`approvalTimeoutMs`、`approvalHandoffMs`。
- `ChatSessionStore.chatIdOf(sessionId)` 反查；`PendingQuestionState.cardActionExtra`
  串接点（审批按钮与问答按钮共用一个 cardAction 订阅，避免覆盖式注册互顶）。

### 修复 / 加固

- 审批应答器以 `prepend` 注册在 `ctx.root`：dsh-api-remotes 在引擎启动时注册的
  远端转发应答器位于 waterfall 外层，不 prepend 则飞书应答器轮不到；root 注册
  覆盖 resume 恢复的会话（cordis waterfall 沿派发 fiber 祖先链收集 hook，
  无 scope tag 的 ctx 恒被收集）。disposer 经 `ctx.effect` 挂回插件 fiber 防泄漏。
- 审批卡片发送成功时不再重复发送文本兜底（去双份通知）。
- 问答/审批的流式收尾 promise 补 `.catch`，防 unhandled rejection。

### 验证记录（真机）

- 审批远程批：飞书收卡 → 点「允许这一次」→ 工具执行、目标文件创建（多轮）。
- 60s 交接：飞书 60s 未批 → 飞书卡定型「等待超时」→ 请求交回手机/GUI 弹窗。
- 问答双通道：飞书选择卡 + DSH-go 提问卡同现；飞书回「1」→ bot 拿到答案继续，
  DSH-go 侧显示「已回答」收场。

### 已知限制

- 交接后手机弹窗的 30s 自动拒是 dsh-go app 行为；若要「两边都立即收场且远程
  不限时」，需改 dsh-go `notify_state.dart` 的 timeout→rejected 映射并重编 APK。
- 群聊启用时群内任何成员都能点审批按钮；按人限制请保持群聊禁用或自行扩展
  operator 校验。
