import { httpRequest } from '../util/Http'
import type { HttpRequestConfig } from '../util/Http'
import PQueue from 'p-queue'
import type { WebhookTelegramConfig } from '../interface/Config'
import type { LogLevel } from './Logger'
import { flushQueue } from './Queue'

const telegramQueue = new PQueue({
    interval: 1000,
    intervalCap: 2,
    carryoverConcurrencyCount: true
})

function getTelegramEmoji(level: LogLevel): string {
    switch (level) {
        case 'error':
            return '❌'
        case 'warn':
            return '⚠️'
        case 'info':
            return 'ℹ️'
        case 'debug':
            return '🐛'
        default:
            return '📝'
    }
}

const TELEGRAM_MAX_MESSAGE_LENGTH = 4096

export function escapeMarkdownV2CodeBlock(text: string): string {
    return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`')
}

function fitTelegramCodeBlock(emoji: string, content: string): string {
    const prefix = `${emoji}\n\`\`\`\n`
    const suffix = '\n```'
    const truncNote = ' …(truncated)'
    const maxEscapedLen = TELEGRAM_MAX_MESSAGE_LENGTH - prefix.length - suffix.length

    let escaped = escapeMarkdownV2CodeBlock(content)
    if (escaped.length > maxEscapedLen) {
        const budget = Math.max(0, maxEscapedLen - truncNote.length)
        let cut = escaped.slice(0, budget)
        // 避免在奇数个末尾反斜杠处截断破坏 MarkdownV2 转义
        let trailingSlashes = 0
        for (let i = cut.length - 1; i >= 0 && cut[i] === '\\'; i--) trailingSlashes++
        if (trailingSlashes % 2 === 1) cut = cut.slice(0, -1)
        escaped = `${cut}${truncNote}`
    }

    return `${prefix}${escaped}${suffix}`
}

export async function sendTelegram(config: WebhookTelegramConfig, content: string, level: LogLevel): Promise<void> {
    if (!config?.botToken || !config?.chatId) return

    const emoji = getTelegramEmoji(level)
    const message = fitTelegramCodeBlock(emoji, content)

    const url = `https://api.telegram.org/bot${config.botToken}/sendMessage`

    const request: HttpRequestConfig = {
        method: 'POST',
        url: url,
        headers: { 'Content-Type': 'application/json' },
        data: {
            chat_id: config.chatId,
            text: message,
            parse_mode: 'MarkdownV2',
            disable_notification: level === 'debug'
        },
        timeout: 10000
    }

    await telegramQueue.add(async () => {
        try {
            await httpRequest(request)
        } catch (err) {
            const status =
                (err as { response?: { status?: number }; status?: number })?.response?.status ??
                (err as { status?: number })?.status

            if (status === 429) return
            if (status === 401 || status === 403) {
                console.warn(`[Telegram] 推送鉴权失败（HTTP ${status}），请检查 botToken/chatId`)
                return
            }
            console.warn(`[Telegram] 推送失败: ${err instanceof Error ? err.message : String(err)}`)
        }
    })
}

export function flushTelegramQueue(timeoutMs = 5000): Promise<void> {
    return flushQueue(telegramQueue, timeoutMs)
}
