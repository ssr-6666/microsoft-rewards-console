import { httpRequest } from '../util/Http'
import type { HttpRequestConfig } from '../util/Http'
import PQueue from 'p-queue'
import type { WebhookNtfyConfig } from '../interface/Config'
import type { LogLevel } from './Logger'
import { flushQueue } from './Queue'

const ntfyQueue = new PQueue({
    interval: 1000,
    intervalCap: 2,
    carryoverConcurrencyCount: true
})

function sanitizeHeaderValue(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim()
}

export async function sendNtfy(config: WebhookNtfyConfig, content: string, level: LogLevel): Promise<void> {
    if (!config?.url) return

    let priority = config.priority
    switch (level) {
        case 'error':
            priority = 5 // Highest
            break

        case 'warn':
            priority = 4
            break

        default:
            break
    }

    const headers: Record<string, string> = { 'Content-Type': 'text/plain' }
    if (config.title) headers['Title'] = sanitizeHeaderValue(config.title)
    if (config.tags?.length) headers['Tags'] = sanitizeHeaderValue(config.tags.join(','))
    if (priority) headers['Priority'] = String(priority)
    if (config.token) headers['Authorization'] = `Bearer ${sanitizeHeaderValue(config.token)}`

    const baseUrl = config.url.replace(/\/+$/, '')
    const topic = config.topic?.trim().replace(/^\/+/, '')
    const url = topic ? `${baseUrl}/${topic}` : baseUrl

    const request: HttpRequestConfig = {
        method: 'POST',
        url: url,
        headers,
        data: content,
        timeout: 10000
    }

    await ntfyQueue.add(async () => {
        try {
            await httpRequest(request)
        } catch (err) {
            const status = (err as { response?: { status?: number }; status?: number })?.response?.status ?? (err as { status?: number })?.status
            if (status === 429) return
            console.warn(`[Ntfy] 推送失败: ${err instanceof Error ? err.message : String(err)}`)
        }
    })
}

export function flushNtfyQueue(timeoutMs = 5000): Promise<void> {
    return flushQueue(ntfyQueue, timeoutMs)
}
