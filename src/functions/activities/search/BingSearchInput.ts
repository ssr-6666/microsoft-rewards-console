import { randomBytes } from 'crypto'
import type { Page } from 'patchright'

import { URLs } from '../../../constants/urls'
import type { MicrosoftRewardsBot } from '../../../index'

export const BING_SEARCH_BOX = '#sb_form_q'
const BING_SUBMIT_SELECTORS = [
    '#search_icon',
    '#sb_form_go',
    'label[for="sb_form_go"]',
    'form#sb_form button[type="submit"]',
    'form#sb_form input[type="submit"]'
]

function normalizeQuery(query: string): string {
    return query.replace(/[\r\n]+/g, ' ').trim()
}

function isSearchNavigated(currentUrl: string, previousUrl: string, expectedQuery: string): boolean {
    try {
        const cur = new URL(currentUrl)
        if (!cur.pathname.toLowerCase().startsWith('/search')) return false
        if (currentUrl !== previousUrl) return true

        const q = (cur.searchParams.get('q') ?? '').trim()
        return q.length > 0 && q.toLowerCase() === expectedQuery.toLowerCase()
    } catch {
        return false
    }
}

async function waitForSearchNavigation(
    page: Page,
    previousUrl: string,
    expectedQuery: string,
    timeoutMs: number
): Promise<boolean> {
    if (isSearchNavigated(page.url(), previousUrl, expectedQuery)) {
        await page.waitForLoadState('domcontentloaded', { timeout: 4000 }).catch(() => {})
        return true
    }

    const navigated = await page
        .waitForURL(url => isSearchNavigated(url.href, previousUrl, expectedQuery), {
            timeout: timeoutMs,
            waitUntil: 'domcontentloaded'
        })
        .then(() => true)
        .catch(() => false)

    if (navigated) return true
    return isSearchNavigated(page.url(), previousUrl, expectedQuery)
}

function buildFallbackSearchUrl(currentUrl: string, query: string): string {
    const cvid = randomBytes(16).toString('hex').toUpperCase()
    const base = URLs.bing.search(query, cvid)
    try {
        const cur = new URL(currentUrl)
        if (cur.hostname.toLowerCase().endsWith('.bing.com')) {
            const target = new URL(base)
            target.protocol = cur.protocol
            target.hostname = cur.hostname
            return target.href
        }
    } catch {}
    return base
}

async function tryFormOrButtonSubmit(page: Page): Promise<boolean> {
    for (const selector of BING_SUBMIT_SELECTORS) {
        try {
            const btn = page.locator(selector).first()
            if (await btn.isVisible().catch(() => false)) {
                await btn.click({ timeout: 2500 })
                return true
            }
        } catch {}
    }

    try {
        return await page.evaluate(() => {
            const form = document.querySelector<HTMLFormElement>('#sb_form')
            if (!form) return false
            if (typeof form.requestSubmit === 'function') form.requestSubmit()
            else form.submit()
            return true
        })
    } catch {
        return false
    }
}

export async function submitBingSearchQuery(
    page: Page,
    rawQuery: string,
    bot: MicrosoftRewardsBot,
    isMobile: boolean,
    logContext = 'SEARCH-BING'
): Promise<'enter' | 'form' | 'fallback-url'> {
    const query = normalizeQuery(rawQuery)
    const beforeUrl = page.url()
    const searchBox = page.locator(BING_SEARCH_BOX).first()

    await searchBox.waitFor({ state: 'visible', timeout: 15000 })
    await bot.browser.utils.ghostClick(page, BING_SEARCH_BOX, { clickCount: 3 })
    await searchBox.focus().catch(() => {})
    await searchBox.fill('')

    const charDelay =
        query.length > 35 ? bot.utils.randomDelay(25, 55) : bot.utils.randomDelay(45, 90)
    await searchBox.pressSequentially(query, { delay: charDelay }).catch(async () => {
        await searchBox.fill(query)
    })

    const typedValue = await searchBox.inputValue().catch(() => '')
    if (!typedValue.trim()) {
        await searchBox.fill(query)
    }

    // 1. 首选在搜索框内按 Enter 提交
    await searchBox.press('Enter').catch(async () => {
        await page.keyboard.press('Enter')
    })
    if (await waitForSearchNavigation(page, beforeUrl, query, 4500)) {
        await page.locator('#b_results').first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {})
        return 'enter'
    }

    // 2. 若首页拦截了 Enter（如新版 textarea 或下拉面板），回退点击搜索按钮或提交表单
    const submitted = await tryFormOrButtonSubmit(page)
    if (submitted && (await waitForSearchNavigation(page, beforeUrl, query, 4500))) {
        bot.logger.debug(
            isMobile,
            logContext,
            `回车未触发跳转，已通过表单按钮提交搜索 | 查询="${query}"`
        )
        await page.locator('#b_results').first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {})
        return 'form'
    }

    // 3. 终极兜底：直接导航至当前 Bing 域名的搜索结果页，避免停留在首页原地空转
    const fallbackUrl = buildFallbackSearchUrl(beforeUrl, query)
    bot.logger.debug(
        isMobile,
        logContext,
        `搜索框提交未跳转，已回退至搜索结果直链 | 查询="${query}"`
    )
    await page.goto(fallbackUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
    await page.locator('#b_results').first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {})
    return 'fallback-url'
}
