/**
 * dsh-feishu-bot — DeepSeek Harness 飞书（Feishu/Lark）机器人插件。
 *
 * 功能：
 * - 绑定：配置飞书自建应用的 appId/appSecret，通过官方 SDK 的 WebSocket
 *   长连接接入（免公网回调地址），SDK 内置自动重连；
 * - 互动（入站）：用户给机器人发消息 → 按 mode 处理
 *   （echo 回显 / llm 用 ctx.llm 自动回复 / agent 转交给 DSH agent 回复）；
 * - 互动（出站）：注册 feishu_* 模型工具，让 DSH agent 主动发消息、
 *   回复、查会话、查消息、查连接状态、发交互卡片、发起确认问答；
 * - 确认问答：agent 调用 ask_user_question 时问题以「按钮卡片 + 编号提示」
 *   发到飞书（点按钮/回编号/回复选项文字/超时兜底），不再只在 Web 界面挂起；
 * - 会话延续：chat→会话映射落盘，dsh web 重启后自动 resume 原 DSH 会话。
 *
 * 加载方式（profile 的 cordis.patch.yml）：
 * ```yaml
 * - id: feishu-bot
 *   name: dsh-feishu-bot
 *   config:
 *     appId: 'env:FEISHU_APP_ID'
 *     appSecret: 'env:FEISHU_APP_SECRET'
 *     mode: llm
 *     provider: deepseek-official
 *     model: deepseek-v4-flash
 * ```
 *
 * @module dsh-feishu-bot
 */
import z from '@deepseek-ai/schemastery';
import { FeishuService } from "./service.js";
import { attachInbound } from "./inbound.js";
import { registerFeishuTools } from "./tools.js";
import { PendingQuestionState } from "./questions.js";
import { PendingApprovalState } from "./approval-bridge.js";
import { ChatSessionStore, ModelOverrideStore } from "./persistence.js";
export const name = 'feishu-bot';
export const Config = z.object({
    appId: z.string().required().description('飞书自建应用的 App ID（cli_xxx），支持 env:VAR 从环境变量读取'),
    appSecret: z.string().required().description('飞书自建应用的 App Secret，支持 env:VAR 从环境变量读取'),
    domain: z.union(['feishu', 'lark']).default('feishu'),
    loggerLevel: z.union(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    dmMode: z.union(['open', 'allowlist', 'pair', 'disabled']).default('open'),
    dmAllowlist: z.array(z.string()).default([]),
    groupAllowlist: z.array(z.string()).default([]),
    requireMention: z.boolean().default(true),
    respondToMentionAll: z.boolean().default(false),
    mode: z.union(['echo', 'llm', 'agent']).default('llm'),
    /** 回复消息的排版格式：markdown 富文本渲染（代码块/表格/列表）或纯文本。 */
    replyFormat: z.union(['markdown', 'text']).default('markdown'),
    questionTimeoutMs: z.number().min(1000).default(600_000),
    /** 是否把工具权限审批（approval/request）转成飞书按钮卡片。 */
    approvals: z.boolean().default(false),
    /** 审批卡片等待回答的超时（ms）。 */
    approvalTimeoutMs: z.number().min(1000).default(600_000),
    /** 飞书优先审批的交接时限（ms）；0 = 不交接。 */
    approvalHandoffMs: z.number().min(0).default(60_000),
    persistSessions: z.boolean().default(true),
    segmentChars: z.number().min(1000).max(30000).default(8000),
    eagerPlaceholder: z.boolean().default(true),
    streamPlaceholder: z.string().default('收到，正在处理…'),
    systemPrompt: z.string().default('你是部署在飞书上的智能助手。请用简洁、友好的中文回答用户的问题；'
        + '涉及代码时直接给出可运行的代码块。'),
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string(),
    maxHistory: z.number().min(0).default(20),
    agentId: z.string(),
    agentPreset: z.string(),
    workspace: z.string(),
    commands: z.boolean().default(true),
    resetCommands: z.array(z.string()).default(['/new', '/reset']),
    attachHistory: z.number().min(0).default(5),
    pushChatId: z.string(),
    tools: z.boolean().default(true),
});
/** 把 `env:VAR` 形式的配置值解析为环境变量值。 */
export function resolveSecret(raw) {
    if (raw.startsWith('env:')) {
        const name = raw.slice(4);
        const value = process.env[name];
        if (value === undefined) {
            throw new Error(`feishu-bot: 环境变量 ${name} 未设置（配置项使用了 env: 引用）`);
        }
        return value;
    }
    return raw;
}
export function apply(ctx, config) {
    const service = new FeishuService(ctx, {
        appId: resolveSecret(config.appId),
        appSecret: resolveSecret(config.appSecret),
        domain: config.domain,
        loggerLevel: config.loggerLevel,
        policy: {
            dmMode: config.dmMode,
            dmAllowlist: config.dmAllowlist,
            groupAllowlist: config.groupAllowlist,
            requireMention: config.requireMention,
            respondToMentionAll: config.respondToMentionAll,
        },
        // 流式卡片分段：超过 segmentChars 自动 rollover 成多张卡片（按代码围栏/标题切）。
        // streamInitialText：占位卡片文案（v0.6.7 回合开始即上屏，工具期不再静默）。
        outbound: {
            streamMaxElementChars: config.segmentChars ?? 8000,
            streamInitialText: config.streamPlaceholder ?? '收到，正在处理…',
        },
    });
    // 插件卸载时断开长连接。
    ctx.effect(() => {
        return () => {
            void service.disconnect().catch((error) => {
                ctx.logger.warn('feishu: 断开长连接失败', error);
            });
        };
    });
    // 建立长连接（SDK 自动重连；初始失败只记录日志，不阻断插件加载）。
    void service.connect()
        .then(() => {
        const identity = service.getBotIdentity();
        ctx.logger.info(`feishu: 长连接已就绪（机器人：${identity?.name ?? identity?.openId ?? 'unknown'}）`);
    })
        .catch((error) => {
        ctx.logger.error('feishu: 连接长连接失败，请检查 appId/appSecret 与网络（SDK 将自动重试）', error);
    });
    // 入站互动：飞书消息 → 机器人回复。
    // 共享状态：会话绑定 / 流式转发 / 飞书侧确认问答 / 持久化映射。
    const questions = new PendingQuestionState(ctx, service, config.questionTimeoutMs ?? 600_000);
    const store = config.persistSessions === false ? undefined : ChatSessionStore.load();
    // /model 覆盖独立于会话映射持久化（不受 persistSessions 开关影响）。
    const shared = {
        stateByChat: new Map(),
        relays: new Map(),
        chatByAgent: new Map(),
        questions,
        store,
        modelStore: ModelOverrideStore.load(),
    };
    // 工具权限审批 → 飞书按钮卡片（approvals: true 时启用）。
    // agent 里需要升级沙箱权限时，Harness 走 approval/request waterfall；
    // 这里注册应答器，只接手属于飞书会话的 agent，其余 next() 交回 GUI。
    if (config.approvals === true) {
        const approvals = new PendingApprovalState(ctx, service, {
            timeoutMs: config.approvalTimeoutMs ?? 600_000,
            chatIdFor: (agentId) => shared.chatByAgent.get(agentId),
        });
        shared.approvals = approvals;
        // 卡片按钮点击：串接到 questions 已注册的 cardAction 上（channel.on
        // 是覆盖式注册，这里若再 on 一次会把问答的处理器顶掉）。
        questions.cardActionExtra = (evt) => approvals.onCardAction(evt);
        // 飞书优先 + 限时交接（默认 60s）：飞书卡片先答；限时内未答则收场飞书卡
        // 并 next() 交回 GUI/手机弹窗正常弹出。背景：dsh-go app 退后台且手机操控
        // 通道就绪时，原生手机弹窗 30s 无人应答即 timeout→rejected，且该答案经
        // 远端投影与本地 waterfall 并行生效；并行竞速会把它当有效回答而作废飞书卡。
        // prepend + ctx.root：dsh-api-remotes 启动时注册的远端转发应答器在外层，
        // 不 prepend 飞书应答器轮不到；root 覆盖 resume 会话（cordis waterfall 沿
        // 派发 fiber 祖先链收集 hook，无 scope tag 的 ctx 恒收）。
        const handoffMs = config.approvalHandoffMs ?? 60_000;
        const disposeApprovalAnswerer = ctx.root.on('approval/request', async (request, next) => {
            const agentId = request?.agent?.id;
            // 反查路径：chatByAgent（飞书驱动最准）→ store 按 sessionId → store 按
            // agentId（feishu 会话的 agentId 即 sessionId）。
            const sessionId = request?.agent?.session?.id;
            const chatId = (agentId === undefined ? undefined : shared.chatByAgent.get(agentId)) ??
                (typeof shared.store?.chatIdOf === 'function' ? shared.store.chatIdOf(sessionId) : undefined) ??
                (typeof shared.store?.chatIdOf === 'function' ? shared.store.chatIdOf(agentId) : undefined);
            ctx.logger.info(`feishu: approval/request agent=${agentId} session=${sessionId} chatId=${chatId} approvals=${config.approvals}`);
            // 不属于飞书会话 → 完全交给后面的应答器（GUI/手机弹窗）。
            if (chatId === undefined)
                return next();
            const feishuP = approvals
                .request({
                chatId,
                agentId,
                toolName: request.toolName ?? request.tool ?? 'unknown',
                reason: request.reason,
                signal: request.signal,
            })
                .catch(() => 'cancelled');
            const outcome = handoffMs > 0
                ? await Promise.race([
                    feishuP,
                    new Promise((resolve) => setTimeout(() => resolve('handoff'), handoffMs)),
                ])
                : await feishuP;
            if (outcome === 'handoff') {
                try {
                    approvals.cancelFor(chatId, 'timeout');
                }
                catch { /* best effort */ }
                ctx.logger.info(`feishu: approval ${handoffMs}ms handoff to GUI/phone prompt`);
                return next();
            }
            if (outcome === 'allowed-once' || outcome === 'rejected')
                return outcome;
            ctx.logger.info(`feishu: approval feishu channel gave up (${outcome}), falling back to GUI`);
            return next();
        }, { prepend: true });
        ctx.effect(() => disposeApprovalAnswerer);
    }
    attachInbound(ctx, service, config, shared);
    // 出站互动：模型可调用 feishu_* 工具。
    if (config.tools !== false) {
        registerFeishuTools(ctx, service, config.pushChatId, questions);
    }
}
//# sourceMappingURL=index.js.map