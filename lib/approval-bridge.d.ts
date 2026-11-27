import type { Context } from '@deepseek-ai/cordis';
import type { CardActionEvent } from '@larksuiteoapi/node-sdk';
import type { FeishuService } from './service.ts';
/** Harness 审批结局词汇。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
/** 审批收尾原因（内部）。 */
export type ApprovalSettleKind = 'allowed' | 'rejected' | 'cancelled' | 'aborted' | 'timeout' | 'superseded';
export interface ApprovalBridgeOptions {
    timeoutMs?: number;
    chatIdFor?: (agentId: string) => string | undefined;
}
/** 审批等待状态：按 rid 索引，按 chatId 归组（便于对话取消时一并清理）。 */
export declare class PendingApprovalState {
    private ctx;
    private service;
    private timeoutMs;
    private chatIdFor;
    private byRid;
    private byChat;
    /**
     * 发起审批前钩子（inbound.ts 注入）：收尾当前打字机流式卡片，
     * 避免审批等待期间卡片被 cardkit 服务端超时关闭。
     */
    onApprovalPresented?: (chatId: string, agentId?: string) => void;
    /**
     * 审批结束钩子（inbound.ts 注入）：为后续输出重建占位流式卡片。
     */
    onApprovalResolved?: (chatId: string, agentId?: string) => void;
    constructor(ctx: Context, service: FeishuService, options?: ApprovalBridgeOptions);
    /**
     * 发起一次审批：发卡片 + 等用户点按钮。
     * @returns Harness 审批结局：'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
     */
    request(input: {
        chatId: string;
        agentId?: string;
        toolName: string;
        reason?: string;
        signal?: AbortSignal;
    }): Promise<ApprovalOutcome>;
    /** 发送审批卡片；仅卡片不可用时才发文本兜底提示（避免每次双份通知）。 */
    private present;
    /** 用户点了按钮：返回 true 表示已消费该次点击。 */
    onCardAction(evt: CardActionEvent): boolean;
    /** 用户用文本回复审批（兜底通道）：返回 true 表示已消费。 */
    consumeTextAnswer(chatId: string, text: string): boolean;
    /** 该会话是否有未完结审批。 */
    hasPending(chatId: string): boolean;
    /** 取消该会话全部待审批（/new、/cancel、交接 GUI 时调用）。 */
    cancelFor(chatId: string, kind?: ApprovalSettleKind): boolean;
    /** 收尾一次审批：定型卡片并 resolve。 */
    private settle;
    private finalizeCard;
    private push;
    private cleanup;
}
/** 审批交互卡片（schema 2.0；按钮必须是 body.elements 直接子元素）。 */
export declare function buildApprovalCard(pending: {
    toolName: string;
    reason?: string;
    rid: string;
}, timeoutMs: number): object;
/** 审批结束后的结果卡片（无按钮，避免重复点击）。 */
export declare function buildApprovalResultCard(pending: {
    toolName: string;
}, kind: ApprovalSettleKind): object;
/** 文本兜底提示（卡片发送失败时仍可回复关键词）。 */
export declare function buildApprovalHint(pending: {
    toolName: string;
    reason?: string;
}, timeoutMs: number): string;
//# sourceMappingURL=approval-bridge.d.ts.map