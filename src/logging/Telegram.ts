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

const TELEGRAM_CONTENT_LIMIT = 3500

export function escapeMarkdownV2CodeBlock(text: string): string {
    return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`')
}

export async function sendTelegram(config: WebhookTelegramConfig, content: string, level: LogLevel): Promise<void> {
    if (!config?.botToken || !config?.chatId) return

    const emoji = getTelegramEmoji(level)
    const clipped =
        content.length <= TELEGRAM_CONTENT_LIMIT
            ? content
            : `${content.slice(0, TELEGRAM_CONTENT_LIMIT - 14)} …(truncated)`
    const escapedContent = escapeMarkdownV2CodeBlock(clipped)
    const message = `${emoji}\n\`\`\`\n${escapedContent}\n\`\`\``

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
