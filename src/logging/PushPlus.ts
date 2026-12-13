import { httpRequest, redactUrlSecrets } from '../util/Http'
import type { HttpRequestConfig } from '../util/Http'
import PQueue from 'p-queue'
import type { WebhookPushPlusConfig } from '../interface/Config'
import { flushQueue } from './Queue'

const pushPlusQueue = new PQueue({
    interval: 1000,
    intervalCap: 2,
    carryoverConcurrencyCount: true
})

export async function sendPushPlus(config: WebhookPushPlusConfig, content: string): Promise<void> {
    if (!config?.token) return

    const request: HttpRequestConfig = {
        method: 'POST',
        url: 'https://www.pushplus.plus/send',
        headers: { 'Content-Type': 'application/json' },
        data: {
            token: config.token,
            title: config.title,
            content,
            template: config.template,
            channel: config.channel
        },
        timeout: 10000
    }

    await pushPlusQueue.add(async () => {
        try {
            const res = await httpRequest<{ code?: number; msg?: string }>(request)
            const body = res?.data
            if (body && typeof body === 'object' && typeof body.code === 'number' && body.code !== 200) {
                console.warn(`[PushPlus] 推送返回业务错误 (code=${body.code}): ${body.msg ?? 'unknown'}`)
            }
        } catch (err) {
            const status =
                (err as { response?: { status?: number }; status?: number })?.response?.status ??
                (err as { status?: number })?.status
            if (status === 429) return
            console.warn(
                `[PushPlus] 推送失败: ${redactUrlSecrets(err instanceof Error ? err.message : String(err))}`
            )
        }
    })
}

export function flushPushPlusQueue(timeoutMs = 5000): Promise<void> {
    return flushQueue(pushPlusQueue, timeoutMs)
}
