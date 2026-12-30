import type { Page } from 'patchright'

import { URLs } from '../../../constants/urls'
import { SearchQueryQueue } from '../../SearchQueryQueue'
import { BaseActivity } from '../BaseActivity'
import { BonusTracker } from './BonusTracker'
import { SearchProgress } from './SearchProgress'
import { submitBingSearchQuery } from './BingSearchInput'
import { getSearchTargetRatio } from '../../../util/Humanize'
import { errorDiagnostic } from '../../../util/ErrorDiagnostic'
import { isBrowserClosedError } from '../../../util/Utils'
import type { SearchTracker } from '../../../interface/Search'
import type { MissingSearchPoints } from '../../../interface/Points'
import type { MicrosoftRewardsBot } from '../../../index'

const REFRESH_EVERY = 10
const MAX_QUERY_ATTEMPTS = 5
const MAX_CONSECUTIVE_MEASURE_ERRORS = 3
const STAGNANT_DIAG_THRESHOLD = 3
const MAX_SESSION_RECOVERIES = 1
const MAX_COOLDOWN_BACKOFFS = 2
const COOLDOWN_BACKOFF_RANGES_MS: ReadonlyArray<readonly [number, number]> = [
    [8 * 60_000, 11 * 60_000],
    [12 * 60_000, 16 * 60_000]
]

const POINTS_MAX_SEARCHES = 100
const POINTS_STAGNANT_LIMIT = 10
const POST_SUBMIT_DELAY_CREDIT_RATIO = 0.65
const MIN_REMAINING_DELAY_RATIO = 0.65
const MIN_REMAINING_DELAY_FLOOR_MS = 10_000

export interface BingPageLoginSignals {
    signInVisible: boolean
    hasLegacyProfile: boolean
    hasAvatar: boolean
    hasRewardsBalance: boolean
    hasAccountMenu: boolean
}

export function evaluateBingSignedInState(signals: BingPageLoginSignals): boolean {
    if (signals.signInVisible) return false
    return (
        signals.hasLegacyProfile ||
        signals.hasAvatar ||
        signals.hasRewardsBalance ||
        signals.hasAccountMenu
    )
}

/**
 * 温和搜索节拍计算：
 * 将提交搜索后的等待、滚动与结果页浏览耗时按 65% 折抵到配置的 searchDelay 中，
 * 同时保留下限保护，确保在默认 25~60s + 12s 浏览配置下，真实单次完整搜索间隔维持在 ~50s/次 左右。
 */
export function computeRemainingSearchDelayMs(
    configuredDelayMs: number,
    minDelayMs: number,
    postSubmitElapsedMs: number
): number {
    const safeConfigured = Math.max(0, Number.isFinite(configuredDelayMs) ? configuredDelayMs : 0)
    if (safeConfigured <= 0) return 0

    const safeMin = Math.max(0, Number.isFinite(minDelayMs) ? minDelayMs : 0)
    const safeElapsed = Math.max(0, Number.isFinite(postSubmitElapsedMs) ? postSubmitElapsedMs : 0)

    const creditMs = Math.floor(safeElapsed * POST_SUBMIT_DELAY_CREDIT_RATIO)
    const minRemainingMs = Math.min(
        safeConfigured,
        Math.max(Math.floor(safeMin * MIN_REMAINING_DELAY_RATIO), Math.min(MIN_REMAINING_DELAY_FLOOR_MS, safeConfigured))
    )

    return Math.max(minRemainingMs, safeConfigured - creditMs)
}

const RESULT_LINK = '#b_results .b_algo h2 a, #b_results .b_algo h2, #b_results li.b_algo a'
const CHALLENGE_PATTERN =
    /turnstile|cf-challenge|captcha|verify you are human|are you a robot|unusual traffic|人机验证|安全验证|异常流量|请完成验证/i

type BingSubmitMethod = 'enter' | 'form' | 'fallback-url'

interface SessionStats {
    totalGained: number
    performed: number
    stagnant: number
    stoppedByCooldown: boolean
    stoppedByChallenge: boolean
    abortedByError: boolean
    abortedBySignal: boolean
}

interface SearchPageDiagnostic {
    submitMethod: BingSubmitMethod
    hostPath: string
    isSearchPath: boolean
    hasQueryParam: boolean
    title: string
    signedIn: boolean
    signInVisible: boolean
    resultCount: number
    challenge: boolean
    hasU: boolean
    hasMuid: boolean
    hasRwBf: boolean
    likelyCause: string
}

export class Search extends BaseActivity {
    private searchCount = 0

    private async waitInterruptible(delayMs: number, signal?: AbortSignal): Promise<boolean> {
        if (signal?.aborted) return false
        if (!signal) {
            await this.bot.utils.wait(delayMs)
            return true
        }
        return await new Promise<boolean>(resolve => {
            const onAbort = () => {
                clearTimeout(timer)
                resolve(false)
            }
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort)
                resolve(true)
            }, Math.max(0, delayMs))
            signal.addEventListener('abort', onAbort, { once: true })
        })
    }

    public async doSearch(page: Page, isMobile: boolean, signal?: AbortSignal): Promise<number> {
        const startBalance = Number(this.bot.userData.currentPoints ?? 0)
        this.bot.logger.info(isMobile, 'SEARCH-BING', `开始必应搜索 | 当前余额=${startBalance}`)

        const tracker = new PointsTracker(this.bot, isMobile)
        try {
            const stats = await this.runSearchSession(page, isMobile, tracker, signal)

            if (stats.stoppedByChallenge) {
                this.bot.searchIncompleteForCurrentAccount = true
                this.bot.logger.warn(
                    isMobile,
                    tracker.context,
                    `检测到人机验证或异常流量拦截页，已提前中止本轮搜索 | ${tracker.progress()}`
                )
            } else if (stats.performed >= tracker.maxSearches && !tracker.done()) {
                this.bot.searchIncompleteForCurrentAccount = true
                this.bot.logger.warn(
                    isMobile,
                    tracker.context,
                    `已达 ${tracker.maxSearches} 次搜索上限但积分仍有缺口 | ${tracker.progress()}`
                )
            } else if (
                stats.totalGained === 0 &&
                !tracker.done() &&
                (stats.stagnant >= tracker.stagnantLimit || stats.stoppedByCooldown)
            ) {
                this.bot.searchIncompleteForCurrentAccount = true
                this.bot.logger.warn(
                    isMobile,
                    tracker.context,
                    `本轮搜索未获得积分（${tracker.progress()}，执行=${stats.performed}次），大概率处于微软深度搜索冷却或隐性限流；建议间隔 4~6 小时后再单跑补刷`
                )
            } else if (
                !tracker.done() &&
                (stats.stoppedByCooldown || stats.abortedByError || stats.stagnant >= tracker.stagnantLimit)
            ) {
                this.bot.searchIncompleteForCurrentAccount = true
                this.bot.logger.warn(
                    isMobile,
                    tracker.context,
                    `本轮搜索因冷却或连续未得分提前中止（${tracker.progress()}，已获得=${stats.totalGained}，执行=${stats.performed}次）；建议稍后再单跑补刷`
                )
            }

            this.bot.logger.info(
                isMobile,
                tracker.context,
                `必应搜索完成 | 获得积分=${stats.totalGained} | 当前余额=${this.bot.userData.currentPoints} | 之前余额=${startBalance} | 搜索次数=${stats.performed} | ${tracker.progress()}`
            )
            return stats.totalGained
        } finally {
            if (!page.isClosed()) {
                await page.goto(URLs.bing.origin).catch(() => {})
            }
        }
    }

    public async doBonusSearches(page: Page, signal?: AbortSignal): Promise<number> {
        const isMobile = this.bot.isMobile
        const tracker = new BonusTracker(this.bot, isMobile)

        const stats = await this.runSearchSession(page, isMobile, tracker, signal)

        if (!tracker.started) return 0

        const done = tracker.done() && !tracker.offerLost
        const reason = done
            ? 'offer complete'
            : tracker.offerLost
              ? 'offer no longer present'
              : stats.abortedBySignal
                ? 'aborted by peer failure'
                : stats.stoppedByChallenge
                  ? 'challenge detected'
                  : stats.stoppedByCooldown
                    ? 'stopped by search cooldown'
                    : stats.abortedByError
                      ? 'search session error'
                      : stats.performed >= tracker.maxSearches
                        ? 'reached maxBonusSearches'
                        : stats.stagnant >= tracker.stagnantLimit
                          ? `${tracker.stagnantLimit} idle searches`
                          : 'query pool exhausted'

        this.bot.logger.info(
            isMobile,
            tracker.context,
            `奖励搜索${done ? '完成' : '中止'}（${reason}） | 获得积分=${stats.totalGained} | 当前余额=${this.bot.userData.currentPoints} | ${tracker.progress()} | 搜索次数=${stats.performed}`,
            done || stats.totalGained > 0 ? 'green' : undefined
        )
        return stats.totalGained
    }

    private async runSearchSession(
        page: Page,
        isMobile: boolean,
        tracker: SearchTracker,
        signal?: AbortSignal
    ): Promise<SessionStats> {
        const stats: SessionStats = {
            totalGained: 0,
            performed: 0,
            stagnant: 0,
            stoppedByCooldown: false,
            stoppedByChallenge: false,
            abortedByError: false,
            abortedBySignal: false
        }

        try {
            if (signal?.aborted) {
                stats.abortedBySignal = true
                return stats
            }

            const ready = await tracker.prepare()
            if (!ready) return stats

            const queryQueue = new SearchQueryQueue(this.bot)
            const topicCount = await queryQueue.prepare()
            if (!topicCount) {
                this.bot.logger.warn(isMobile, tracker.context, '无可用主搜索主题，跳过')
                return stats
            }
            this.bot.logger.info(
                isMobile,
                tracker.context,
                `查询队列就绪 | 主题数=${topicCount} | clusterSearch=${this.bot.config.searchSettings.clusterSearch}`
            )

            await this.bot.browser.func.synchronizeActiveBrowserCookies('SEARCH-COOKIE-SEED', true)
            await page.goto(URLs.bing.origin)
            await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
            await this.bot.browser.utils.tryDismissAllMessages(page)

            let consecutiveMeasureErrors = 0
            let diagLoggedInStreak = false
            let sessionRecoveryCount = 0
            let cooldownBackoffCount = 0
            let diagnosticSnapshotCaptured = false

            while (!tracker.done() && stats.performed < tracker.maxSearches && stats.stagnant < tracker.stagnantLimit) {
                if (signal?.aborted) {
                    stats.abortedBySignal = true
                    break
                }

                const query = await queryQueue.next()
                if (!query) {
                    this.bot.logger.warn(isMobile, tracker.context, '查询队列已耗尽，停止')
                    break
                }

                await this.bot.browser.func.synchronizeActiveBrowserCookies('SEARCH-COOKIE-SEED', true)
                const submitMethod = await this.bingSearch(page, query, isMobile, signal)
                if (signal?.aborted) {
                    stats.abortedBySignal = true
                    break
                }
                stats.performed++

                await this.bot.browser.func.synchronizeActiveBrowserCookies('SEARCH-COOKIE-CAPTURE')

                let gained: number
                try {
                    gained = await tracker.measure()
                    consecutiveMeasureErrors = 0
                } catch (measureError) {
                    if (isBrowserClosedError(measureError)) {
                        throw measureError
                    }
                    consecutiveMeasureErrors++
                    const msg = measureError instanceof Error ? measureError.message : String(measureError)
                    if (consecutiveMeasureErrors >= MAX_CONSECUTIVE_MEASURE_ERRORS) {
                        throw measureError
                    }
                    this.bot.logger.warn(
                        isMobile,
                        tracker.context,
                        `测分接口瞬时异常 (${consecutiveMeasureErrors}/${MAX_CONSECUTIVE_MEASURE_ERRORS})，跳过本轮结算并继续下一次搜索 | ${msg}`
                    )
                    await this.bot.utils.wait(2000)
                    continue
                }

                if (gained > 0) {
                    stats.stagnant = 0
                    diagLoggedInStreak = false
                    stats.totalGained += gained
                    this.bot.logger.info(
                        isMobile,
                        tracker.context,
                        `获得积分=${gained} | 当前余额=${this.bot.userData.currentPoints} | 查询="${query}" | ${tracker.progress()}`,
                        'green'
                    )
                } else {
                    stats.stagnant++
                    this.bot.logger.info(
                        isMobile,
                        tracker.context,
                        `未获得积分 ${stats.stagnant}/${tracker.stagnantLimit} | 查询="${query}" | ${tracker.progress()}`
                    )

                    if (stats.stagnant === STAGNANT_DIAG_THRESHOLD && !diagLoggedInStreak) {
                        diagLoggedInStreak = true
                        const diag = await this.inspectSearchPage(page, submitMethod, isMobile)
                        this.bot.logger.warn(
                            isMobile,
                            'SEARCH-DIAG',
                            `连续 ${stats.stagnant} 次未获得积分自检 | 疑似原因=${diag.likelyCause}` +
                                ` | submit=${diag.submitMethod} | url=${diag.hostPath}(q=${diag.hasQueryParam})` +
                                ` | signedIn=${diag.signedIn} | signInVisible=${diag.signInVisible}` +
                                ` | results=${diag.resultCount} | challenge=${diag.challenge}` +
                                ` | cookies(_U/${diag.hasU ? '1' : '0'},MUID/${diag.hasMuid ? '1' : '0'},_RwBf/${diag.hasRwBf ? '1' : '0'})` +
                                ` | title="${diag.title}"`
                        )

                        const needsReauth =
                            !diag.challenge && (diag.signInVisible || !diag.hasU || (!isMobile && !diag.signedIn))
                        let recovered = false

                        if (
                            needsReauth &&
                            sessionRecoveryCount < MAX_SESSION_RECOVERIES &&
                            typeof this.bot.refreshBingSession === 'function'
                        ) {
                            sessionRecoveryCount++
                            this.bot.logger.warn(
                                isMobile,
                                'SEARCH-DIAG',
                                `检测到必应搜索页疑似掉登录，尝试自动重新验证 Bing 会话 (${sessionRecoveryCount}/${MAX_SESSION_RECOVERIES})`
                            )
                            try {
                                recovered = await this.bot.refreshBingSession(page)
                                if (recovered) {
                                    await page.goto(URLs.bing.origin)
                                    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
                                    await this.bot.browser.utils.tryDismissAllMessages(page)
                                    stats.stagnant = 0
                                    diagLoggedInStreak = false
                                    this.bot.logger.info(
                                        isMobile,
                                        'SEARCH-DIAG',
                                        'Bing 会话自动重验完成，已重置无分计数并继续搜索',
                                        'green'
                                    )
                                }
                            } catch (recoveryError) {
                                if (isBrowserClosedError(recoveryError)) throw recoveryError
                                this.bot.logger.warn(
                                    isMobile,
                                    'SEARCH-DIAG',
                                    `Bing 会话自动重验失败 | ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`
                                )
                            }
                        }

                        const hasAbnormalPage =
                            diag.challenge ||
                            !diag.isSearchPath ||
                            !diag.hasQueryParam ||
                            diag.resultCount === 0 ||
                            (needsReauth && !recovered)

                        if (hasAbnormalPage && !diagnosticSnapshotCaptured && this.bot.config.errorDiagnostics) {
                            diagnosticSnapshotCaptured = true
                            await errorDiagnostic(
                                page,
                                new Error(`Search stagnant diagnostic: ${diag.likelyCause}`)
                            ).catch(() => {})
                        }

                        if (diag.challenge) {
                            stats.stoppedByChallenge = true
                            this.bot.logger.warn(
                                isMobile,
                                'SEARCH-DIAG',
                                '检测到必应人机验证或异常流量拦截页，立即停止本轮搜索避免触发更严格风控'
                            )
                            break
                        }

                        const isLikelyCooldown = !hasAbnormalPage && !needsReauth
                        if (isLikelyCooldown) {
                            if (cooldownBackoffCount < MAX_COOLDOWN_BACKOFFS) {
                                const range = COOLDOWN_BACKOFF_RANGES_MS[cooldownBackoffCount] ?? [
                                    12 * 60_000,
                                    16 * 60_000
                                ]
                                cooldownBackoffCount++
                                const targetWaitMs = this.bot.utils.randomDelay(range[0], range[1])
                                this.bot.logger.warn(
                                    isMobile,
                                    'SEARCH-COOLDOWN',
                                    `检测到疑似微软搜索冷却，暂停连搜进入第 ${cooldownBackoffCount}/${MAX_COOLDOWN_BACKOFFS} 次静默退避（目标约 ${(targetWaitMs / 60_000).toFixed(1)} 分钟）`
                                )

                                const waitStartedAt = Date.now()
                                let tasksRun = 0
                                if (typeof this.bot.runDuringSearchCooldown === 'function') {
                                    try {
                                        tasksRun = await this.bot.runDuringSearchCooldown(targetWaitMs)
                                    } catch (interleaveError) {
                                        if (isBrowserClosedError(interleaveError)) throw interleaveError
                                        this.bot.logger.warn(
                                            isMobile,
                                            'SEARCH-COOLDOWN',
                                            `静默退避期穿插执行待办任务时出现异常 | ${interleaveError instanceof Error ? interleaveError.message : String(interleaveError)}`
                                        )
                                    }
                                }

                                const elapsedMs = Date.now() - waitStartedAt
                                const remainingWaitMs = Math.max(0, targetWaitMs - elapsedMs)
                                if (tasksRun > 0) {
                                    this.bot.logger.info(
                                        isMobile,
                                        'SEARCH-COOLDOWN',
                                        `静默退避期已穿插完成 ${tasksRun} 项待办任务（耗时 ${(elapsedMs / 60_000).toFixed(1)} 分钟）` +
                                            (remainingWaitMs > 0
                                                ? `，继续静默等待 ${(remainingWaitMs / 60_000).toFixed(1)} 分钟后恢复搜索`
                                                : '，已覆盖退避时长，立即恢复搜索'),
                                        'green'
                                    )
                                }

                                if (remainingWaitMs > 0) {
                                    const completed = await this.waitInterruptible(remainingWaitMs, signal)
                                    if (!completed) {
                                        stats.abortedBySignal = true
                                        break
                                    }
                                }

                                if (typeof page.isClosed === 'function' && page.isClosed()) {
                                    throw new Error('Target page, context or browser has been closed')
                                }

                                await page.goto(URLs.bing.origin)
                                await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
                                await this.bot.browser.utils.tryDismissAllMessages(page)
                                stats.stagnant = 0
                                diagLoggedInStreak = false
                                this.bot.logger.info(
                                    isMobile,
                                    'SEARCH-COOLDOWN',
                                    `第 ${cooldownBackoffCount}/${MAX_COOLDOWN_BACKOFFS} 次冷却静默退避结束，恢复必应搜索`
                                )
                            } else {
                                stats.stoppedByCooldown = true
                                this.bot.logger.warn(
                                    isMobile,
                                    'SEARCH-COOLDOWN',
                                    `已完成 ${MAX_COOLDOWN_BACKOFFS} 次冷却退避后仍连续 ${stats.stagnant} 次未获得积分，提前停止本轮搜索以避免继续刺激风控`
                                )
                                break
                            }
                        }
                    }
                }
            }

            return stats
        } catch (error) {
            stats.abortedByError = true
            this.bot.logger.error(
                isMobile,
                tracker.context,
                `搜索会话出错 | ${error instanceof Error ? error.message : String(error)}`
            )
            if (isBrowserClosedError(error)) throw error
            return stats
        }
    }

    private async inspectSearchPage(
        page: Page,
        submitMethod: BingSubmitMethod,
        isMobile: boolean
    ): Promise<SearchPageDiagnostic> {
        let hostPath: string
        let isSearchPath = false
        let hasQueryParam = false

        try {
            const rawUrl = page.url()
            const parsed = new URL(rawUrl)
            hostPath = `${parsed.hostname}${parsed.pathname}`
            isSearchPath = parsed.pathname.toLowerCase().startsWith('/search')
            hasQueryParam = Boolean(parsed.searchParams.get('q')?.trim())
        } catch {
            hostPath = String(page.url?.() ?? 'unknown').slice(0, 80)
        }

        let title = ''
        let signedIn = false
        let signInVisible = false
        let resultCount = 0
        let challenge = false

        try {
            const domInfo = await page.evaluate(() => {
                const isVisible = (el: Element | null): boolean => {
                    if (!el) return false
                    const style = window.getComputedStyle(el)
                    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
                        return false
                    }
                    const rect = el.getBoundingClientRect()
                    return rect.width > 0 || rect.height > 0
                }

                const signInEl = document.querySelector('#id_s, a#id_l[href*="/fd/auth/signin"]')
                const signInVisibleNow = isVisible(signInEl)

                const profileEl = document.querySelector('#id_n, #hb_n')
                const profileText = (profileEl?.textContent ?? '').trim()
                const hasLegacyProfile = isVisible(profileEl) && profileText.length > 0

                const avatarEl = document.querySelector('#id_p')
                const hasAvatar = Boolean(
                    avatarEl &&
                        (avatarEl.hasAttribute('src') ||
                            avatarEl.hasAttribute('data-src') ||
                            isVisible(avatarEl))
                )

                const rewardsCounterEl = document.querySelector(
                    '#rh_rwm [data-tag="RewardsHeader.Counter"], #rh_rwm .points-container, #id_rc'
                )
                const rewardsCounterText = (rewardsCounterEl?.textContent ?? '').trim()
                const rewardsWidget = document.querySelector('#rh_rwm[data-content]')
                let rewardsWidgetSignedIn = false
                if (rewardsWidget) {
                    try {
                        const raw = rewardsWidget.getAttribute('data-content') || ''
                        if (raw) {
                            const parsed = JSON.parse(atob(raw)) as { isRewardsUser?: boolean; balance?: unknown }
                            rewardsWidgetSignedIn =
                                parsed?.isRewardsUser === true ||
                                (typeof parsed?.balance === 'number' && Number.isFinite(parsed.balance))
                        }
                    } catch {}
                }
                const hasRewardsBalance =
                    (isVisible(rewardsCounterEl) && /\d/.test(rewardsCounterText)) || rewardsWidgetSignedIn

                const accountMenuEl = document.querySelector(
                    'a#id_l[aria-controls="id_d"], button#id_l[aria-controls="id_d"]'
                )
                const accountMenuHref = (accountMenuEl?.getAttribute('href') ?? '').toLowerCase()
                const hasAccountMenu =
                    Boolean(accountMenuEl) &&
                    !accountMenuHref.includes('/fd/auth/signin') &&
                    isVisible(accountMenuEl)

                const results = document.querySelectorAll('#b_results .b_algo, #b_results li.b_algo').length
                const bodySample = (document.body?.innerText ?? '').slice(0, 1500)
                const iframeSrcs = [...document.querySelectorAll('iframe')]
                    .map(frame => frame.getAttribute('src') ?? '')
                    .join(' ')

                return {
                    title: (document.title ?? '').trim().slice(0, 60),
                    signInVisible: signInVisibleNow,
                    hasLegacyProfile,
                    hasAvatar,
                    hasRewardsBalance,
                    hasAccountMenu,
                    resultCount: results,
                    challengeSample: `${document.title ?? ''} ${bodySample} ${iframeSrcs}`
                }
            })

            title = domInfo.title
            signInVisible = domInfo.signInVisible
            signedIn = evaluateBingSignedInState(domInfo)
            resultCount = domInfo.resultCount
            challenge = CHALLENGE_PATTERN.test(domInfo.challengeSample)
        } catch (error) {
            if (isBrowserClosedError(error)) throw error
        }

        let hasU = false
        let hasMuid = false
        let hasRwBf = false
        try {
            const ctx = page.context?.()
            if (ctx && typeof ctx.cookies === 'function') {
                const now = Date.now() / 1000
                const bingCookies = (await ctx.cookies()).filter(
                    c => c.domain.toLowerCase().includes('bing.com') && (c.expires === -1 || c.expires > now)
                )
                hasU = bingCookies.some(c => c.name === '_U' && Boolean(c.value))
                hasMuid = bingCookies.some(c => c.name === 'MUID' && Boolean(c.value))
                hasRwBf = bingCookies.some(c => c.name === '_RwBf' && Boolean(c.value))
            }
        } catch (error) {
            if (isBrowserClosedError(error)) throw error
        }

        let likelyCause = '页面与登录态均正常，大概率触发微软搜索冷却/隐性限流'
        if (challenge) {
            likelyCause = '命中必应人机验证或异常流量拦截页'
        } else if (signInVisible || !hasU || (!isMobile && !signedIn)) {
            likelyCause = '必应搜索页未登录或登录态丢失'
        } else if (!isSearchPath || !hasQueryParam) {
            likelyCause = '未停留在有效搜索结果页'
        } else if (resultCount === 0) {
            likelyCause = '搜索结果页未渲染常规结果（疑似空页或风控拦截页）'
        }

        return {
            submitMethod,
            hostPath,
            isSearchPath,
            hasQueryParam,
            title,
            signedIn,
            signInVisible,
            resultCount,
            challenge,
            hasU,
            hasMuid,
            hasRwBf,
            likelyCause
        }
    }

    private async bingSearch(
        page: Page,
        query: string,
        isMobile: boolean,
        signal?: AbortSignal
    ): Promise<BingSubmitMethod> {
        this.searchCount++

        if (this.searchCount % REFRESH_EVERY === 0) {
            await page.goto(URLs.bing.origin)
            await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
            await this.bot.browser.utils.tryDismissAllMessages(page)
        }

        for (let attempt = 1; attempt <= MAX_QUERY_ATTEMPTS; attempt++) {
            if (signal?.aborted) return 'enter'
            try {
                if (attempt > 1) {
                    const hasBox = await page
                        .locator('#sb_form_q')
                        .first()
                        .isVisible()
                        .catch(() => false)
                    if (!hasBox) {
                        await page.goto(URLs.bing.origin)
                        await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
                        await this.bot.browser.utils.tryDismissAllMessages(page)
                    }
                }

                await page.evaluate(() => window.scrollTo({ left: 0, top: 0, behavior: 'auto' }))
                await page.keyboard.press('Home')
                if (!(await this.waitInterruptible(300, signal))) return 'enter'

                const submitMethod = await submitBingSearchQuery(page, query, this.bot, isMobile, 'SEARCH-BING')
                const submittedAt = Date.now()
                if (!(await this.waitInterruptible(1200, signal))) return submitMethod

                if (this.bot.config.searchSettings.scrollRandomResults) {
                    if (!(await this.waitInterruptible(600, signal))) return submitMethod
                    await this.randomScroll(page, isMobile)
                }
                if (this.bot.config.searchSettings.clickRandomResults) {
                    if (!(await this.waitInterruptible(600, signal))) return submitMethod
                    await this.clickRandomLink(page, isMobile, signal)
                }

                const configuredDelayMs = this.bot.utils.randomDelay(
                    this.bot.config.searchSettings.searchDelay.min,
                    this.bot.config.searchSettings.searchDelay.max
                )
                const rawMinDelay = this.bot.config.searchSettings.searchDelay.min
                const minDelayMs =
                    typeof rawMinDelay === 'number' ? rawMinDelay : this.bot.utils.stringToNumber(rawMinDelay)
                const postSubmitElapsedMs = Math.max(0, Date.now() - submittedAt)
                const remainingDelayMs = computeRemainingSearchDelayMs(
                    configuredDelayMs,
                    minDelayMs,
                    postSubmitElapsedMs
                )
                await this.waitInterruptible(remainingDelayMs, signal)

                return submitMethod
            } catch (error) {
                if (isBrowserClosedError(error)) throw error
                this.bot.logger.warn(
                    isMobile,
                    'SEARCH-BING',
                    `搜索尝试 ${attempt}/${MAX_QUERY_ATTEMPTS} 失败 | 查询="${query}" | ${error instanceof Error ? error.message : String(error)}`
                )
                if (attempt === MAX_QUERY_ATTEMPTS) throw error
                if (!(await this.waitInterruptible(2000, signal))) return 'fallback-url'
            }
        }

        return 'fallback-url'
    }

    private async randomScroll(page: Page, isMobile: boolean) {
        try {
            await page.evaluate(() => {
                const maxScroll = Math.max(1, document.body.scrollHeight - window.innerHeight)
                window.scrollTo({ left: 0, top: Math.floor(Math.random() * maxScroll), behavior: 'auto' })
            })
        } catch (error) {
            if (isBrowserClosedError(error)) throw error
            this.bot.logger.error(
                isMobile,
                'SEARCH-RANDOM-SCROLL',
                `随机滚动过程中出现错误 | ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    private async clickRandomLink(page: Page, isMobile: boolean, signal?: AbortSignal) {
        try {
            const firstResult = page.locator(RESULT_LINK).first()
            const hasVisibleResult = await firstResult
                .waitFor({ state: 'visible', timeout: 2500 })
                .then(() => true)
                .catch(() => false)

            if (!hasVisibleResult) {
                this.bot.logger.debug(
                    isMobile,
                    'SEARCH-RANDOM-CLICK',
                    '当前搜索结果页未找到可点击的常规结果链接，跳过随机点击'
                )
                return
            }

            const searchPageUrl = page.url()
            const clicked = await this.bot.browser.utils.ghostClick(page, RESULT_LINK)
            if (!clicked) return

            const visitTimeMs = this.bot.utils.stringToNumber(this.bot.config.searchSettings.searchResultVisitTime)
            if (!(await this.waitInterruptible(visitTimeMs, signal))) return

            if (isMobile) {
                await page.goto(searchPageUrl)
            } else {
                const newTab = await this.bot.browser.utils.getLatestTab(page)
                await this.bot.browser.utils.closeTabs(newTab)

                // 防止结果链接在当前标签页同页跳转外站导致下一轮搜索超时找不到 #sb_form_q
                const stillOnBingSearch = (() => {
                    try {
                        const cur = new URL(page.url())
                        const host = cur.hostname.toLowerCase()
                        return (
                            (host === 'bing.com' || host.endsWith('.bing.com')) &&
                            cur.pathname.toLowerCase().startsWith('/search')
                        )
                    } catch {
                        return false
                    }
                })()

                if (!stillOnBingSearch) {
                    this.bot.logger.debug(
                        isMobile,
                        'SEARCH-RANDOM-CLICK',
                        '桌面端随机点击触发了同页跳转，正在返回必应搜索页'
                    )
                    await page.goto(searchPageUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(async () => {
                        await page.goto(URLs.bing.origin, { waitUntil: 'domcontentloaded', timeout: 15000 })
                    })
                }
            }
        } catch (error) {
            if (isBrowserClosedError(error)) throw error
            this.bot.logger.error(
                isMobile,
                'SEARCH-RANDOM-CLICK',
                `随机点击过程中出现错误 | ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }
}

class PointsTracker implements SearchTracker {
    public readonly context = 'SEARCH-BING'
    public readonly maxSearches = POINTS_MAX_SEARCHES
    public readonly stagnantLimit = POINTS_STAGNANT_LIMIT

    private missing: MissingSearchPoints = { mobilePoints: 0, desktopPoints: 0, edgePoints: 0, totalPoints: 0 }
    private readonly runOnZeroPoints: boolean
    private readonly searchProgress: SearchProgress
    private reservedPoints = 0

    constructor(
        private bot: MicrosoftRewardsBot,
        private isMobile: boolean
    ) {
        this.runOnZeroPoints = this.bot.config.searchSettings.runOnZeroPoints ?? false
        this.searchProgress = new SearchProgress(this.bot)
    }

    async prepare(): Promise<boolean> {
        this.missing = await this.searchProgress.getMissing(this.isMobile)
        this.bot.logger.info(
            this.isMobile,
            this.context,
            `剩余搜索积分 | Edge=${this.missing.edgePoints} | 桌面端=${this.missing.desktopPoints} | 移动端=${this.missing.mobilePoints}`
        )

        const ratio = getSearchTargetRatio()
        if (ratio < 1 && this.missing.totalPoints > 0) {
            // 单次搜索计 3 分，保留分取整到 3 的倍数，避免出现"差 1~2 分"的精确残留
            this.reservedPoints = Math.floor((this.missing.totalPoints * (1 - ratio)) / 3) * 3
            if (this.reservedPoints > 0) {
                this.bot.logger.info(
                    this.isMobile,
                    this.context,
                    `拟人化：搜索目标随机打折 | 比例=${ratio.toFixed(2)} | 当前剩余=${this.missing.totalPoints} | 计划保留=${this.reservedPoints} 分不拿（humanize.searchTargetRatio）`
                )
            }
        }

        if (this.missing.totalPoints <= 0) {
            if (!this.runOnZeroPoints) {
                this.bot.logger.info(
                    this.isMobile,
                    this.context,
                    '无可赚搜索积分，跳过（runOnZeroPoints 已禁用）'
                )
                return false
            }
            this.bot.logger.info(
                this.isMobile,
                this.context,
                '未报告搜索积分，但 runOnZeroPoints 已启用，仍继续搜索'
            )
        }
        return true
    }

    async measure(): Promise<number> {
        const updated = await this.searchProgress.getMissing(this.isMobile)
        const gained = Math.max(0, this.missing.totalPoints - updated.totalPoints)
        this.missing = updated

        if (gained > 0) {
            this.bot.userData.currentPoints = Number(this.bot.userData.currentPoints ?? 0) + gained
            this.bot.userData.gainedPoints = (this.bot.userData.gainedPoints ?? 0) + gained
        }
        return gained
    }

    done(): boolean {
        return !this.runOnZeroPoints && this.missing.totalPoints <= this.reservedPoints
    }

    progress(): string {
        return `remaining=${this.missing.totalPoints}`
    }
}
