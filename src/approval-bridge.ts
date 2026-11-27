/**
 * 飞书侧「工具权限审批」桥接：把 Harness 的 approval/request waterfall 接到飞书，
 * 用户在飞书里点「允许 / 拒绝」按钮拍板，而不是只弹在 Web GUI / 手机弹窗上。
 *
 * 背景：agent 模式跑在飞书里时，手机可能不在身边。工具需要升级沙箱权限
 * （例如写工作区外的文件、执行受限命令）时，Harness 会走 approval/request
 * 事件找 answerer；默认只有 GUI/手机弹窗 answerer，飞书侧完全看不到，
 * 于是请求只能等超时、最终 fail-closed，远程办公就卡住了。
 *
 * 注意（dsh-go 行为）：app 退后台且手机操控通道就绪时，审批走原生手机弹窗，
 * 30s 无人应答即 timeout→rejected（dsh-go notify_state.dart / phone_channel.dart）。
 * 因此 index.ts 的应答器采用「飞书优先 + 限时交接」而非并行竞速，避免这个
 * 自动 rejected 作废飞书卡片。
 *
 * 安全边界：
 * - 只在配置显式开启（approvals: true）时生效；
 * - 按钮 value 带一次性 rid，点击后立即失效，不可重复使用；
 * - 超时 / 中止 / 插件卸载都会取消本次审批，Harness 侧 fail-closed；
 * - 用户点「拒绝」返回 rejected，点「允许」返回 allowed-once（仅这一次）。
 *
 * @module dsh-feishu-bot/approval-bridge
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CardActionEvent } from '@larksuiteoapi/node-sdk'
import type { FeishuService } from './service.ts'

/** Harness 审批结局词汇。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** 审批收尾原因（内部）。 */
export type ApprovalSettleKind =
  | 'allowed'
  | 'rejected'
  | 'cancelled'
  | 'aborted'
  | 'timeout'
  | 'superseded'

interface PendingApproval {
  rid: string
  chatId: string
  agentId?: string
  toolName: string
  reason?: string
  signal?: AbortSignal
  resolve: (outcome: ApprovalOutcome) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  onAbort?: () => void
  finished: boolean
  cardMessageId?: string
}

export interface ApprovalBridgeOptions {
  timeoutMs?: number
  chatIdFor?: (agentId: string) => string | undefined
}

/** 审批等待状态：按 rid 索引，按 chatId 归组（便于对话取消时一并清理）。 */
export class PendingApprovalState {
  private ctx: Context
  private service: FeishuService
  private timeoutMs: number
  private chatIdFor: (agentId: string) => string | undefined
  private byRid = new Map<string, PendingApproval>()
  private byChat = new Map<string, PendingApproval[]>()
  /**
   * 发起审批前钩子（inbound.ts 注入）：收尾当前打字机流式卡片，
   * 避免审批等待期间卡片被 cardkit 服务端超时关闭。
   */
  onApprovalPresented?: (chatId: string, agentId?: string) => void
  /**
   * 审批结束钩子（inbound.ts 注入）：为后续输出重建占位流式卡片。
   */
  onApprovalResolved?: (chatId: string, agentId?: string) => void

  constructor(ctx: Context, service: FeishuService, options?: ApprovalBridgeOptions) {
    this.ctx = ctx
    this.service = service
    this.timeoutMs = options?.timeoutMs ?? 300_000
    this.chatIdFor = options?.chatIdFor ?? (() => undefined)
  }

  /**
   * 发起一次审批：发卡片 + 等用户点按钮。
   * @returns Harness 审批结局：'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
   */
  async request(input: {
    chatId: string
    agentId?: string
    toolName: string
    reason?: string
    signal?: AbortSignal
  }): Promise<ApprovalOutcome> {
    const { chatId, agentId, toolName, reason, signal } = input
    if (signal?.aborted) return 'cancelled'
    const rid = randomUUID()
    const pending: PendingApproval = {
      rid,
      chatId,
      agentId,
      toolName,
      reason,
      signal,
      resolve: () => {},
      reject: () => {},
      timer: setTimeout(() => {}, 0),
      finished: false,
      cardMessageId: undefined,
    }
    const outcome = new Promise<ApprovalOutcome>((resolve, reject) => {
      pending.resolve = resolve
      pending.reject = reject
    })
    pending.timer = setTimeout(() => {
      this.settle(pending, 'timeout')
    }, Math.max(this.timeoutMs, 1000))
    // 绑定中止信号：Harness 取消（用户切走、回合结束）时同步收尾。
    if (signal !== undefined) {
      pending.onAbort = () => this.settle(pending, 'aborted')
      signal.addEventListener('abort', pending.onAbort, { once: true })
    }
    this.push(pending)
    try {
      this.onApprovalPresented?.(chatId, agentId)
    } catch (error) {
      this.ctx.logger.warn('feishu: onApprovalPresented 钩子异常（不影响审批）', error)
    }
    void this.present(pending).catch((error) => {
      this.ctx.logger.warn('feishu: 审批卡片发送失败（将等待超时后 fail-closed）', error)
    })
    try {
      return await outcome
    } catch {
      return 'cancelled'
    }
  }

  /** 发送审批卡片；仅卡片不可用时才发文本兜底提示（避免每次双份通知）。 */
  private async present(pending: PendingApproval): Promise<void> {
    let cardOk = false
    try {
      const result = await this.service.sendCard(
        pending.chatId,
        buildApprovalCard(pending, this.timeoutMs),
      )
      pending.cardMessageId = result?.messageId
      cardOk = true
    } catch (error) {
      this.ctx.logger.warn('feishu: 审批卡片发送失败，改用文本提示', error)
    }
    // 文本兜底：无卡片客户端也能操作（回复「允许/拒绝」关键词）。
    if (!cardOk) {
      await this.service
        .send(pending.chatId, { text: buildApprovalHint(pending, this.timeoutMs) })
        .catch(() => {})
    }
  }

  /** 用户点了按钮：返回 true 表示已消费该次点击。 */
  onCardAction(evt: CardActionEvent): boolean {
    const value = (evt as { action?: { value?: unknown } }).action?.value
    if (typeof value !== 'object' || value === null) return false
    const rid = (value as { feishu_approval?: unknown }).feishu_approval
    if (typeof rid !== 'string') return false
    const pending = this.byRid.get(rid)
    if (!pending || pending.finished || pending.chatId !== evt.chatId) return false
    const decision = (value as { d?: unknown }).d
    this.settle(pending, decision === 'allow' ? 'allowed' : 'rejected')
    return true
  }

  /** 用户用文本回复审批（兜底通道）：返回 true 表示已消费。 */
  consumeTextAnswer(chatId: string, text: string): boolean {
    const stack = this.byChat.get(chatId)
    if (!stack) return false
    const pending = [...stack].reverse().find((p) => !p.finished)
    if (!pending) return false
    const t = String(text ?? '').trim().toLowerCase()
    if (['允许', '同意', 'allow', 'yes', 'y', 'ok', '1'].includes(t)) {
      this.settle(pending, 'allowed')
      return true
    }
    if (['拒绝', '不同意', 'deny', 'no', 'n', '2'].includes(t)) {
      this.settle(pending, 'rejected')
      return true
    }
    return false
  }

  /** 该会话是否有未完结审批。 */
  hasPending(chatId: string): boolean {
    const stack = this.byChat.get(chatId)
    return stack !== undefined && stack.some((p) => !p.finished)
  }

  /** 取消该会话全部待审批（/new、/cancel、交接 GUI 时调用）。 */
  cancelFor(chatId: string, kind: ApprovalSettleKind = 'cancelled'): boolean {
    const stack = this.byChat.get(chatId)
    if (!stack || stack.length === 0) return false
    let cancelled = false
    for (const pending of [...stack]) {
      if (pending.finished) continue
      cancelled = true
      this.settle(pending, kind)
    }
    return cancelled
  }

  /** 收尾一次审批：定型卡片并 resolve。 */
  private settle(pending: PendingApproval, kind: ApprovalSettleKind): void {
    if (pending.finished) return
    pending.finished = true
    clearTimeout(pending.timer)
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
    const outcomeMap: Record<ApprovalSettleKind, ApprovalOutcome> = {
      allowed: 'allowed-once',
      rejected: 'rejected',
      cancelled: 'cancelled',
      aborted: 'cancelled',
      timeout: 'cancelled',
      // 另一通道（GUI 弹窗）先答了：本次审批作废，结局按取消处理。
      superseded: 'cancelled',
    }
    // 卡片定型（失败不影响结果回流）。
    void this.finalizeCard(pending, kind).catch(() => {})
    try {
      this.onApprovalResolved?.(pending.chatId, pending.agentId)
    } catch (error) {
      this.ctx.logger.warn('feishu: onApprovalResolved 钩子异常（不影响审批）', error)
    }
    this.cleanup(pending)
    pending.resolve(outcomeMap[kind] ?? 'cancelled')
  }

  private async finalizeCard(pending: PendingApproval, kind: ApprovalSettleKind): Promise<void> {
    if (pending.cardMessageId === undefined) return
    const card = buildApprovalResultCard(pending, kind)
    await this.service.updateCard(pending.cardMessageId, card)
  }

  private push(pending: PendingApproval): void {
    const stack = this.byChat.get(pending.chatId) ?? []
    stack.push(pending)
    this.byChat.set(pending.chatId, stack)
    this.byRid.set(pending.rid, pending)
  }

  private cleanup(pending: PendingApproval): void {
    clearTimeout(pending.timer)
    this.byRid.delete(pending.rid)
    const stack = this.byChat.get(pending.chatId)
    if (!stack) return
    const next = stack.filter((p) => p.rid !== pending.rid)
    if (next.length === 0) this.byChat.delete(pending.chatId)
    else this.byChat.set(pending.chatId, next)
  }
}

/** 审批交互卡片（schema 2.0；按钮必须是 body.elements 直接子元素）。 */
export function buildApprovalCard(
  pending: { toolName: string; reason?: string; rid: string },
  timeoutMs: number,
): object {
  const minutes = Math.max(1, Math.round(timeoutMs / 60000))
  const elements = [
    {
      tag: 'markdown',
      content: '🔐 **需要你的授权**',
    },
    {
      tag: 'markdown',
      content: [
        `工具：\`${pending.toolName}\``,
        pending.reason ? `原因：${pending.reason}` : undefined,
        `（${minutes} 分钟内未操作将自动拒绝）`,
      ]
        .filter(Boolean)
        .join('\n'),
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '✅ 允许这一次' },
      type: 'primary',
      value: { feishu_approval: pending.rid, d: 'allow' },
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '🚫 拒绝' },
      type: 'danger',
      value: { feishu_approval: pending.rid, d: 'deny' },
    },
  ]
  return {
    schema: '2.0',
    // update_multi 必须显式为 true 才允许后续 PATCH 定型（显式 false 会被
    // 飞书拒绝创建，见 questions.ts 中 2026-09-02 的事故记录）。
    config: { update_multi: true },
    body: { elements },
  }
}

/** 审批结束后的结果卡片（无按钮，避免重复点击）。 */
export function buildApprovalResultCard(
  pending: { toolName: string },
  kind: ApprovalSettleKind,
): object {
  const text: Record<ApprovalSettleKind, string> = {
    allowed: '✅ 已允许（仅这一次）',
    rejected: '🚫 已拒绝',
    cancelled: '🚫 已取消本次审批',
    aborted: '⚠️ 审批已中止',
    timeout: '⏰ 等待超时，已按拒绝处理',
    superseded: '↩️ 已在另一处（手机弹窗）处理，本次作废',
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `🔐 **授权请求**\n工具：\`${pending.toolName}\`\n→ ${text[kind] ?? text.cancelled}`,
        },
      ],
    },
  }
}

/** 文本兜底提示（卡片发送失败时仍可回复关键词）。 */
export function buildApprovalHint(
  pending: { toolName: string; reason?: string },
  timeoutMs: number,
): string {
  const minutes = Math.max(1, Math.round(timeoutMs / 60000))
  return [
    '🔐 需要你的授权：',
    `工具：${pending.toolName}`,
    pending.reason ? `原因：${pending.reason}` : undefined,
    '',
    `回复「允许」或「拒绝」即可（${minutes} 分钟内有效）。`,
  ]
    .filter((l) => l !== undefined)
    .join('\n')
}
