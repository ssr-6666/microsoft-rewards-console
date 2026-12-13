import { httpRequest, redactUrlSecrets } from '../util/Http'
import type { HttpRequestConfig } from '../util/Http'
import PQueue from 'p-queue'
import type { WebhookServerChanConfig } from '../interface/Config'
import { flushQueue } from './Queue'

const serverChanQueue = new PQueue({
    interval: 1000,
    intervalCap: 2,
    carryoverConcurrencyCount: true
})

export async function sendServerChan(config: WebhookServerChanConfig, content: string): Promise<void> {
    if (!config?.sendKey) return

    const request: HttpRequestConfig = {
        method: 'POST',
        url: `https://sctapi.ft07.com/${config.sendKey}.send`,
        headers: { 'Content-Type': 'application/json' },
        data: {
            title: config.title ?? 'Microsoft-Rewards-Script',
            desp: content
        },
        timeout: 10000
    }

    await serverChanQueue.add(async () => {
        try {
            const res = await httpRequest<{ code?: number; message?: string; info?: string }>(request)
            const body = res?.data
            if (body && typeof body === 'object' && typeof body.code === 'number' && body.code !== 0) {
                console.warn(
                    `[ServerChan] 推送返回业务错误 (code=${body.code}): ${body.message ?? body.info ?? 'unknown'}`
                )
            }
        } catch (err) {
            const status =
                (err as { response?: { status?: number }; status?: number })?.response?.status ??
                (err as { status?: number })?.status
            if (status === 429) return
            console.warn(
                `[ServerChan] 推送失败: ${redactUrlSecrets(err instanceof Error ? err.message : String(err))}`
            )
        }
    })
}

export function flushServerChanQueue(timeoutMs = 5000): Promise<void> {
    return flushQueue(serverChanQueue, timeoutMs)
}
