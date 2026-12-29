import type { Page } from 'patchright'
import readline from 'readline'

export interface PromptOptions {
    question: string
    timeoutSeconds?: number
    validate?: (input: string) => boolean
    transform?: (input: string) => string
}

export function canPromptForInput(): boolean {
    return process.stdin.isTTY === true
}

export function promptInput(options: PromptOptions): Promise<string | null> {
    if (!canPromptForInput()) return Promise.resolve(null)

    const { question, timeoutSeconds = 60, validate, transform } = options

    return new Promise(resolve => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        })

        let resolved = false

        const cleanup = (result: string | null) => {
            if (resolved) return
            resolved = true
            clearTimeout(timer)
            rl.close()
            resolve(result)
        }

        const timer = setTimeout(() => cleanup(null), timeoutSeconds * 1000)

        rl.question(question, answer => {
            let value = answer.trim()
            if (transform) value = transform(value)

            if (validate && !validate(value)) {
                cleanup(null)
                return
            }

            cleanup(value)
        })
    })
}

export async function getSubtitleMessage(page: Page): Promise<string | null> {
    const message = await page
        .waitForSelector('[data-testid="subtitle"], div#oneTimeCodeDescription, [data-testid="description"]', {
            state: 'visible',
            timeout: 1000
        })
        .catch(() => null)

    if (!message) return null

    const text = await message.innerText()
    return text.trim()
}

export function isCookieConsentAlertText(text: string): boolean {
    return /cookie/i.test(text) && /(接受|拒绝|管理|同意|accept|reject)/i.test(text)
}

export async function getErrorMessage(page: Page): Promise<string | null> {
    const firstAlert = await page
        .waitForSelector('div[role="alert"]', { state: 'visible', timeout: 1000 })
        .catch(() => null)
    if (!firstAlert) return null

    const alerts = page.locator('div[role="alert"]')
    const count = await alerts.count().catch(() => 0)
    for (let i = 0; i < count; i++) {
        const el = alerts.nth(i)
        if (!(await el.isVisible().catch(() => false))) continue
        const text = ((await el.innerText().catch(() => '')) || '').trim()
        if (!text || isCookieConsentAlertText(text)) continue
        return text
    }

    return null
}
