import { AsyncLocalStorage } from 'node:async_hooks'
import cluster, { Worker } from 'cluster'
import type { BrowserContext, Cookie, Page } from 'patchright'
import pkg from '../package.json'

import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

import Browser from './browser/Browser'
import BrowserFunc from './browser/BrowserFunc'
import BrowserUtils from './browser/BrowserUtils'
import ReactFunc from './browser/ReactFunc'
import type { PageSnapshot } from './browser/ReactFunc'

import { IpcLog, Logger, formatLocalTimestamp } from './logging/Logger'
import Utils, { isBrowserClosedError } from './util/Utils'
import { loadAccounts, loadConfig } from './util/Load'
import { closeSessionStore, loadResolvedRegion, loadSession, saveResolvedRegion } from './util/SessionStore'
import { checkNodeVersion } from './util/Validator'
import {
    fingerprintMatchesLocale,
    fingerprintMatchesPlatform,
    normalizeCountry,
    resolveAccountLocale
} from './util/Locale'
import type { AccountLocale } from './util/Locale'
import { configureHumanize, shouldSkipRunToday, waitForQuietHours, markRunSucceeded } from './util/Humanize'

import { Login } from './browser/auth/Login'
import Activities from './functions/Activities'
import { SearchManager } from './functions/activities/search/SearchManager'

import type { Account } from './interface/Account'
import HttpClient from './util/Http'
import { sendDiscord, flushDiscordQueue } from './logging/Discord'
import { sendNtfy, flushNtfyQueue } from './logging/Ntfy'
import { sendTelegram, flushTelegramQueue } from './logging/Telegram'
import { sendPushPlus, flushPushPlusQueue } from './logging/PushPlus'
import { sendServerChan, flushServerChanQueue } from './logging/ServerChan'
import { sendClawBot, flushClawBotQueue, ensureClawBotReady } from './logging/ClawBot'
import type { DashboardData } from './interface/DashboardData'
import type { AppDashboardData } from './interface/AppDashBoardData'
import type { AppEarnablePoints } from './interface/Points'

interface ExecutionContext {
    isMobile: boolean
    account: Account
}

interface BrowserSession {
    context: BrowserContext
    fingerprint: BrowserFingerprintWithHeaders
}

interface AccountStats {
    email: string
    initialPoints: number
    finalPoints: number
    collectedPoints: number
    duration: number
    success: boolean
    searchIncomplete?: boolean
    error?: string
}

interface AccountRunResult {
    initialPoints: number
    collectedPoints: number
    skippedForBotWarning?: boolean
    hasIncompleteSearch?: boolean
}

const executionContext = new AsyncLocalStorage<ExecutionContext>()

export function getCurrentContext(): ExecutionContext {
    const context = executionContext.getStore()
    if (!context) {
        return { isMobile: false, account: {} as Account }
    }
    return context
}

async function flushAllWebhooks(timeoutMs = 5000): Promise<void> {
    await Promise.allSettled([
        flushDiscordQueue(timeoutMs),
        flushNtfyQueue(timeoutMs),
        flushTelegramQueue(timeoutMs),
        flushPushPlusQueue(timeoutMs),
        flushServerChanQueue(timeoutMs),
        flushClawBotQueue(timeoutMs)
    ])
    closeSessionStore()
}

interface UserData {
    userName: string
    geoLocale: string
    langCode: string
    timezoneOffset: string
    initialPoints: number
    currentPoints: number
    gainedPoints: number
}

export class MicrosoftRewardsBot {
    public logger: Logger
    public config
    public utils: Utils
    public activities: Activities = new Activities(this)
    public browser: { func: BrowserFunc; utils: BrowserUtils; react: ReactFunc }

    public mainMobilePage!: Page
    public mainDesktopPage!: Page

    public userData: UserData
    public accountLocale: AccountLocale

    public nextActions: Record<string, string> = {}
    public nextRouterStateTree = ''
    public reactSnapshot: PageSnapshot | null = null
    public reactSnapshots: { mobile: PageSnapshot | null; desktop: PageSnapshot | null } = {
        mobile: null,
        desktop: null
    }
    public searchTopicsCache: { key: string; topics: Promise<string[]> } | null = null
    public searchIncompleteForCurrentAccount = false
    public handledPunchCardParentIds = new Set<string>()
    public handledPunchCardChildIds = new Set<string>()

    public accessToken = ''
    public cookies: { mobile: Cookie[]; desktop: Cookie[] }
    private fingerprintMobile?: BrowserFingerprintWithHeaders
    private fingerprintDesktop?: BrowserFingerprintWithHeaders
    private contextRefreshInFlight: { mobile: Promise<boolean> | null; desktop: Promise<boolean> | null } = {
        mobile: null,
        desktop: null
    }

    get fingerprint(): BrowserFingerprintWithHeaders {
        const ctx = this.isMobile ? this.fingerprintMobile : this.fingerprintDesktop
        return (ctx ?? this.fingerprintMobile ?? this.fingerprintDesktop) as BrowserFingerprintWithHeaders
    }

    private activeWorkers: number
    private exitedWorkers: number[]
    private browserFactory: Browser = new Browser(this)
    private accounts: Account[]
    private searchManager: SearchManager
    private login = new Login(this)
    private cooldownWorkHandler: ((budgetMs: number) => Promise<number>) | null = null

    public http!: HttpClient

    constructor() {
        this.userData = {
            userName: '',
            geoLocale: 'US',
            langCode: 'en',
            timezoneOffset: '60',
            initialPoints: 0,
            currentPoints: 0,
            gainedPoints: 0
        }
        this.accountLocale = resolveAccountLocale({ langCode: 'en', geoLocale: 'US' })
        this.logger = new Logger(this)
        this.accounts = []
        this.cookies = { mobile: [], desktop: [] }
        this.utils = new Utils()
        this.searchManager = new SearchManager(this)
        this.browser = {
            func: new BrowserFunc(this),
            utils: new BrowserUtils(this),
            react: new ReactFunc(this)
        }
        this.config = loadConfig()
        this.activeWorkers = this.config.clusters
        this.exitedWorkers = []
    }

    get isMobile(): boolean {
        return getCurrentContext().isMobile
    }

    get currentAccountEmail(): string | null {
        return getCurrentContext().account?.email || null
    }

    get currentAccount(): Account | null {
        return getCurrentContext().account ?? null
    }

    public getPreparedDesktopFingerprint(): BrowserFingerprintWithHeaders | undefined {
        return this.fingerprintDesktop
    }

    public async getDesktopFingerprint(): Promise<BrowserFingerprintWithHeaders | undefined> {
        if (this.fingerprintDesktop) return this.fingerprintDesktop

        const account = this.currentAccount
        if (account?.email && account.saveFingerprint?.desktop) {
            try {
                const session = loadSession(this.config.sessionPath, account.email, false)
                if (
                    session?.fingerprint &&
                    fingerprintMatchesLocale(session.fingerprint, this.accountLocale) &&
                    fingerprintMatchesPlatform(session.fingerprint, false)
                ) {
                    this.fingerprintDesktop = session.fingerprint
                    return this.fingerprintDesktop
                }
            } catch {}
        }

        try {
            this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
            return this.fingerprintDesktop
        } catch {
            // 严禁回退至移动端指纹，避免桌面活动请求携带移动端 UA/Client Hints
            return undefined
        }
    }

    public async refreshBingSession(page: Page): Promise<boolean> {
        const account = this.currentAccount
        if (!account?.email || !page || page.isClosed()) return false
        const verified = await this.login.verifyBingSession(page, account)
        if (!verified) return false
        await this.browser.func.synchronizeActiveBrowserCookies('SEARCH-BING-REAUTH')
        return true
    }

    public async runDuringSearchCooldown(budgetMs: number): Promise<number> {
        if (!this.cooldownWorkHandler) return 0
        return await this.cooldownWorkHandler(budgetMs)
    }

    async refreshCurrentRewardsContext(reason: string): Promise<boolean> {
        const context = getCurrentContext()
        const account = context.account
        const platformKey: 'mobile' | 'desktop' = context.isMobile ? 'mobile' : 'desktop'

        if (!account?.email) {
            this.logger.debug(
                this.isMobile,
                'CONTEXT-REFRESH',
                `无法刷新奖励上下文 | 原因=${reason} | 账户=不可用`
            )
            return false
        }

        const existingRefresh = this.contextRefreshInFlight[platformKey]
        if (existingRefresh) {
            this.logger.debug(
                this.isMobile,
                'CONTEXT-REFRESH',
                `已有同平台刷新任务在途，复用当前刷新结果 | 原因=${reason}`
            )
            return await existingRefresh
        }

        const task = (async (): Promise<boolean> => {
            const existingPage = context.isMobile ? this.mainMobilePage : this.mainDesktopPage
            let recoverySession: BrowserSession | null = null
            let refreshSucceeded = false

            const prevNextActions = { ...this.nextActions }
            const prevNextRouterStateTree = this.nextRouterStateTree
            const prevReactSnapshot = this.reactSnapshot
            const prevPlatformSnapshot = this.reactSnapshots[platformKey]
            const prevDeploymentId = this.browser.func.getRewardsDeploymentId()

            try {
                this.logger.warn(
                    this.isMobile,
                    'CONTEXT-REFRESH',
                    `请求失败后正在刷新奖励浏览器上下文 | 原因=${reason}`
                )

                let activeRefreshPage: Page
                if (!existingPage || existingPage.isClosed()) {
                    recoverySession = await this.browserFactory.createBrowser(account)
                    const recoveryPage = await recoverySession.context.newPage()
                    if (context.isMobile) {
                        this.fingerprintMobile = recoverySession.fingerprint
                    } else {
                        this.fingerprintDesktop = recoverySession.fingerprint
                    }

                    await this.login.login(recoveryPage, account)
                    activeRefreshPage = recoveryPage
                    await this.browser.func.checkpointPageSession(recoveryPage, 'CONTEXT-REFRESH')
                } else {
                    activeRefreshPage = existingPage
                    await this.browser.func.synchronizeActiveBrowserCookies('CONTEXT-REFRESH-COOKIE-SEED', true)
                    try {
                        await this.browser.func.bootstrap(existingPage)
                    } catch {
                        await this.login.login(existingPage, account)
                    }
                    await this.browser.func.checkpointActiveSession('CONTEXT-REFRESH')
                }

                const refreshedCookies = await activeRefreshPage.context().cookies()
                this.logger.info(
                    this.isMobile,
                    'CONTEXT-REFRESH',
                    `奖励上下文刷新成功 | Cookie数=${refreshedCookies.length}`,
                    'green'
                )
                refreshSucceeded = true
                return true
            } catch (error) {
                // 刷新失败时回滚全局引导状态，避免单次刷新失败瘫痪后续活动或与后台任务冲突
                this.nextActions = prevNextActions
                this.nextRouterStateTree = prevNextRouterStateTree
                this.reactSnapshot = prevReactSnapshot
                this.reactSnapshots[platformKey] = prevPlatformSnapshot
                this.browser.func.setRewardsDeploymentId(prevDeploymentId)

                this.logger.error(
                    this.isMobile,
                    'CONTEXT-REFRESH',
                    `奖励上下文刷新失败（已回滚旧引导上下文） | 原因=${reason} | 信息=${error instanceof Error ? error.message : String(error)}`
                )
                return false
            } finally {
                if (recoverySession) {
                    await this.browser.func.closeBrowser(recoverySession.context, account.email, refreshSucceeded)
                }
            }
        })()

        this.contextRefreshInFlight[platformKey] = task
        try {
            return await task
        } finally {
            if (this.contextRefreshInFlight[platformKey] === task) {
                this.contextRefreshInFlight[platformKey] = null
            }
        }
    }

    async initialize(): Promise<void> {
        this.accounts = loadAccounts()
        this.warnExperimental()
    }

    private warnExperimental(): void {
        const exp = this.config.experimental
        const searchFeatures = [exp.apiSearch && 'apiSearch', exp.apiSearchOnBing && 'apiSearchOnBing'].filter(
            Boolean
        ) as string[]

        if (searchFeatures.length) {
            this.logger.warn(
                'main',
                'EXPERIMENTAL',
                `${searchFeatures.join(' + ')} 已启用 - 这些功能通过 HTTP 执行搜索，不使用真实浏览器。` +
                    `此路径属于实验性且不安全，可能导致你的账户被标记或封禁。` +
                    `如不确定，请在 config.experimental 下禁用。`,
                'redBright'
            )
        }

        if (exp.edgeBrowsing) {
            this.logger.warn(
                'main',
                'EXPERIMENTAL',
                'edgeBrowsing 已启用 - Edge 浏览活动将在后台通过 HTTP 上报。' +
                    '此集成为实验性功能；如表现异常，请在 config.experimental 下禁用。'
            )
        }
    }

    async run(): Promise<void> {
        const totalAccounts = this.accounts.length
        const runStartTime = Date.now()

        configureHumanize(this)

        this.logger.info(
            'main',
            'RUN-START',
            `启动微软奖励脚本 | v${pkg.version} | 账户数: ${totalAccounts} | 集群数: ${this.config.clusters}`
        )

        if (this.config.clusters <= 1 || cluster.isPrimary) {
            if (shouldSkipRunToday()) {
                this.logger.info(
                    'main',
                    'RUN-SKIP',
                    '今天已成功完成过一次运行，按 humanize.skipWhenCompletedToday 跳过本次运行'
                )
                await flushAllWebhooks()
                process.exit(0)
            }

            await waitForQuietHours()
        }

        // 主进程启动时检查 ClawBot 凭证：缺失则弹出扫码登录（worker 不重复触发）
        if (cluster.isPrimary) {
            await ensureClawBotReady(this.config.webhook?.clawbot)
        }

        if (this.config.clusters > 1) {
            if (cluster.isPrimary) {
                await this.runMaster(runStartTime)
            } else {
                this.runWorker(runStartTime)
            }
        } else {
            await this.runTasks(this.accounts, runStartTime)
        }
    }

    private async runMaster(runStartTime: number): Promise<void> {
        void this.logger.info('main', 'CLUSTER-PRIMARY', `主进程已启动 | PID: ${process.pid}`)

        const rawChunks = this.utils.chunkArray(this.accounts, this.config.clusters)
        const accountChunks = rawChunks.filter(c => c && c.length > 0)
        this.activeWorkers = accountChunks.length

        if (accountChunks.length === 0) {
            this.logger.warn('main', 'CLUSTER-PRIMARY', '没有待处理的账户分片，直接退出')
            await flushAllWebhooks()
            process.exit(0)
        }

        const allAccountStats: AccountStats[] = []
        let hadWorkerFailure = false

        const onWorkerExit = async (worker: Worker, code?: number, signal?: string): Promise<void> => {
            const { pid } = worker.process

            if (!pid || this.exitedWorkers.includes(pid)) {
                return
            }

            this.exitedWorkers.push(pid)
            this.activeWorkers -= 1

            const failed = (code ?? 0) !== 0 || Boolean(signal)
            if (failed) {
                hadWorkerFailure = true
            }

            this.logger.warn(
                'main',
                'CLUSTER-WORKER-EXIT',
                `worker ${pid} 退出 | 代码: ${code ?? 'n/a'} | 信号: ${signal ?? 'n/a'} | 活跃worker数: ${this.activeWorkers}`
            )

            if (this.activeWorkers <= 0) {
                const totalCollectedPoints = allAccountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
                const totalInitialPoints = allAccountStats.reduce((sum, s) => sum + s.initialPoints, 0)
                const totalFinalPoints = allAccountStats.reduce((sum, s) => sum + s.finalPoints, 0)
                const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

                const hadFailure = hadWorkerFailure || allAccountStats.some(s => !s.success)
                const hadIncompleteSearch = allAccountStats.some(s => s.searchIncomplete)

                this.logger.info(
                    'main',
                    'RUN-END',
                    `全部账户完成 | 处理账户数=${allAccountStats.length} | 获得积分=${totalCollectedPoints} | 原余额=${totalInitialPoints} | 现余额=${totalFinalPoints} | 运行分钟数=${totalDurationMinutes}`,
                    'green'
                )

                await this.sendPushPlusSummary(allAccountStats, runStartTime, hadFailure)
                await this.sendServerChanSummary(allAccountStats, runStartTime, hadFailure)
                await this.sendClawBotSummary(allAccountStats, runStartTime, hadFailure)
                await flushAllWebhooks()

                if (!hadFailure && !hadIncompleteSearch) markRunSucceeded()
                process.exit(hadFailure ? 1 : 0)
            }
        }

        // 在 fork 首个 worker 之前注册 exit/disconnect 监听，避免在 waitBeforeNextAccount 期间丢失早退 worker 的事件
        cluster.on('exit', (worker, code, signal) => {
            void onWorkerExit(worker, code ?? undefined, signal ?? undefined)
        })

        cluster.on('disconnect', worker => {
            const pid = worker.process?.pid
            this.logger.warn('main', 'CLUSTER-WORKER-DISCONNECT', `worker ${pid ?? '?'} 已断开连接`)
        })

        for (const [chunkIndex, chunk] of accountChunks.entries()) {
            if (chunkIndex > 0) {
                await this.waitBeforeNextAccount(chunk[0]?.email)
            }

            const worker = cluster.fork()
            worker.on('message', (msg: { __ipcLog?: IpcLog; __stats?: AccountStats[] }) => {
                if (msg.__stats) {
                    allAccountStats.push(...msg.__stats)
                }

                const log = msg.__ipcLog
                if (log && typeof log.content === 'string') {
                    const { webhook } = this.config
                    const { content, level } = log

                    if (webhook.discord?.enabled && webhook.discord.url) {
                        sendDiscord(webhook.discord.url, content, level)
                    }
                    if (webhook.ntfy?.enabled && webhook.ntfy.url) {
                        sendNtfy(webhook.ntfy, content, level)
                    }
                    if (webhook.telegram?.enabled && webhook.telegram.botToken && webhook.telegram.chatId) {
                        sendTelegram(webhook.telegram, content, level)
                    }
                }
            })
            worker.send?.({ chunk, runStartTime })
        }
    }

    private runWorker(runStartTimeFromMaster?: number): void {
        void this.logger.info('main', 'CLUSTER-WORKER-START', `worker 已生成 | PID: ${process.pid}`)

        process.on('message', async ({ chunk, runStartTime }: { chunk: Account[]; runStartTime: number }) => {
            void this.logger.info(
                'main',
                'CLUSTER-WORKER-TASK',
                `worker ${process.pid} 接收到 ${chunk.length} 个账户。`
            )

            try {
                const stats = await this.runTasks(chunk, runStartTime ?? runStartTimeFromMaster ?? Date.now())

                if (process.send) {
                    await new Promise<void>(resolve => {
                        let settled = false
                        const done = () => {
                            if (settled) return
                            settled = true
                            clearTimeout(timer)
                            resolve()
                        }
                        const timer = setTimeout(done, 3000)
                        try {
                            process.send!({ __stats: stats }, () => done())
                        } catch {
                            done()
                        }
                    })
                }

                await flushAllWebhooks()
                const hadFailure = stats.some(s => !s.success)
                process.exit(hadFailure ? 1 : 0)
            } catch (error) {
                this.logger.error(
                    'main',
                    'CLUSTER-WORKER-ERROR',
                    `worker 任务崩溃: ${error instanceof Error ? error.message : String(error)}`
                )

                await flushAllWebhooks()
                process.exit(1)
            }
        })
    }

    private buildSummaryMessage(accountStats: AccountStats[], runStartTime: number, hadWorkerFailure: boolean): string {
        const totalCollectedPoints = accountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
        const totalInitialPoints = accountStats.reduce((sum, s) => sum + s.initialPoints, 0)
        const totalFinalPoints = accountStats.reduce((sum, s) => sum + s.finalPoints, 0)
        const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)
        const timestamp = formatLocalTimestamp(new Date())

        const lines: string[] = [
            `每日积分摘要 | ${timestamp}`,
            `状态: ${hadWorkerFailure ? '异常' : '完成'}`,
            `账户数: ${accountStats.length}`,
            `总收集积分: +${totalCollectedPoints}`,
            `原始总计: ${totalInitialPoints} → 新总计: ${totalFinalPoints}`,
            `总运行时间: ${totalDurationMinutes}分钟`
        ]

        if (accountStats.length > 0) {
            lines.push('')
            lines.push('账户明细:')
            for (const stat of accountStats) {
                const status = stat.success ? '成功' : '失败'
                const duration = Number.isFinite(stat.duration) ? stat.duration.toFixed(1) : String(stat.duration)
                const error = stat.error ? ` | ${stat.error}` : ''
                lines.push(
                    `${stat.email} | +${stat.collectedPoints} | ${stat.initialPoints}→${stat.finalPoints} | ${duration}秒 | ${status}${error}`
                )
            }
        }

        return lines.join('\n')
    }

    private async sendPushPlusSummary(
        accountStats: AccountStats[],
        runStartTime: number,
        hadWorkerFailure: boolean
    ): Promise<void> {
        const pushplus = this.config?.webhook?.pushplus
        if (!pushplus?.enabled || !pushplus.token) {
            return
        }

        const content = this.buildSummaryMessage(accountStats, runStartTime, hadWorkerFailure)
        await sendPushPlus(pushplus, content)
    }

    private async sendServerChanSummary(
        accountStats: AccountStats[],
        runStartTime: number,
        hadWorkerFailure: boolean
    ): Promise<void> {
        const serverchan = this.config?.webhook?.serverchan
        if (!serverchan?.enabled || !serverchan.sendKey) {
            return
        }

        const content = this.buildSummaryMessage(accountStats, runStartTime, hadWorkerFailure)
        await sendServerChan(serverchan, content)
    }

    private async sendClawBotSummary(
        accountStats: AccountStats[],
        runStartTime: number,
        hadWorkerFailure: boolean
    ): Promise<void> {
        const clawbot = this.config?.webhook?.clawbot
        if (!clawbot?.enabled) {
            return
        }

        const content = this.buildSummaryMessage(accountStats, runStartTime, hadWorkerFailure)
        await sendClawBot(clawbot, content)
    }

    private async runTasks(accounts: Account[], runStartTime: number): Promise<AccountStats[]> {
        const accountStats: AccountStats[] = []

        for (const [accountIndex, account] of accounts.entries()) {
            if (accountIndex > 0) {
                await this.waitBeforeNextAccount(account.email)
            }

            const accountStartTime = Date.now()
            const accountEmail = account.email
            this.userData.userName = this.utils.getEmailUsername(accountEmail)
            this.userData.timezoneOffset = String(new Date().getTimezoneOffset())
            // 每个账户独立结算，避免上一个账户的余额/积分残留到本账户
            this.userData.initialPoints = 0
            this.userData.currentPoints = 0
            this.userData.gainedPoints = 0

            try {
                const cachedRegion =
                    account.geoLocale === 'auto' ? loadResolvedRegion(this.config.sessionPath, accountEmail) : undefined
                this.accountLocale = resolveAccountLocale(account, cachedRegion)
                this.userData.langCode = this.accountLocale.language
                this.userData.geoLocale = this.accountLocale.country ?? 'US'

                this.logger.info(
                    'main',
                    'ACCOUNT-START',
                    `开始处理账户: ${accountEmail} | geoLocale: ${account.geoLocale} | locale: ${this.accountLocale.locale}${
                        cachedRegion ? ` | 缓存区域: ${cachedRegion}` : ''
                    }`
                )

                if (account.proxy.url && !account.proxy.proxyHttp) {
                    this.logger.warn(
                        'main',
                        'PROXY-SECURITY',
                        `${accountEmail} 已配置浏览器代理但显式关闭了 PROXY_HTTP：非浏览器直发 HTTP 接口将走本机直连出口，建议开启 PROXY_HTTP=true 保持同号 IP 一致`
                    )
                }

                this.http = new HttpClient(
                    account.proxy,
                    {
                        'Accept-Language': this.accountLocale.acceptLanguage
                    },
                    {
                        ignoreTlsErrors: Boolean(account.proxy.url && this.config.proxy.ignoreCertificateErrors)
                    }
                )

                let flowError: string | undefined
                const result: AccountRunResult | undefined = await this.Main(account).catch(error => {
                    flowError = error instanceof Error ? error.message : String(error)
                    void this.logger.error(true, 'FLOW', `${accountEmail} 的移动端流程失败: ${flowError}`)
                    return undefined
                })

                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)

                if (result) {
                    const collectedPoints = result.collectedPoints ?? 0
                    const accountInitialPoints = result.initialPoints ?? 0
                    const accountFinalPoints = accountInitialPoints + collectedPoints

                    if (result.skippedForBotWarning) {
                        accountStats.push({
                            email: accountEmail,
                            initialPoints: accountInitialPoints,
                            finalPoints: accountInitialPoints,
                            collectedPoints: 0,
                            duration: parseFloat(durationSeconds),
                            success: false,
                            error: 'Microsoft bot-score warning detected'
                        })

                        this.logger.warn(
                            'main',
                            'ACCOUNT-SKIP',
                            `跳过账户: ${accountEmail} | 原因=Fraud_UserWarning_BotScore_UX | 持续秒数=${durationSeconds}`
                        )
                    } else {
                        accountStats.push({
                            email: accountEmail,
                            initialPoints: accountInitialPoints,
                            finalPoints: accountFinalPoints,
                            collectedPoints: collectedPoints,
                            duration: parseFloat(durationSeconds),
                            success: true,
                            searchIncomplete: Boolean(result.hasIncompleteSearch)
                        })

                        this.logger.info(
                            'main',
                            'ACCOUNT-END',
                            `账户完成: ${accountEmail} | 获得积分=${collectedPoints} | 原余额=${accountInitialPoints} | 现余额=${accountFinalPoints} | 持续秒数=${durationSeconds}`,
                            'green'
                        )
                    }
                } else {
                    const errorDetail = flowError && flowError !== 'undefined'
                        ? flowError.replace(/\r?\n/g, ' ').slice(0, 120)
                        : '流程失败（未捕获到错误详情）'

                    // 流程中途失败时也要把已经拿到的积分如实汇报，
                    // 否则用户会看到"赚了 45 分却显示 0"这种自相矛盾的总结。
                    const partialInitial = this.userData?.initialPoints ?? 0
                    const partialFinal = this.userData?.currentPoints ?? partialInitial
                    const partialGained =
                        this.userData?.gainedPoints && this.userData.gainedPoints > 0
                            ? this.userData.gainedPoints
                            : Math.max(0, partialFinal - partialInitial)

                    accountStats.push({
                        email: accountEmail,
                        initialPoints: partialInitial,
                        finalPoints: partialFinal,
                        collectedPoints: partialGained,
                        duration: parseFloat(durationSeconds),
                        success: false,
                        error: errorDetail
                    })

                    if (partialGained > 0) {
                        this.logger.warn(
                            'main',
                            'ACCOUNT-PARTIAL',
                            `账户中断但已获得部分积分 | ${accountEmail} | 获得积分=${partialGained} | 原余额=${partialInitial} | 现余额=${partialFinal}`
                        )
                    }
                }
            } catch (error) {
                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)
                this.logger.error(
                    'main',
                    'ACCOUNT-ERROR',
                    `${accountEmail} | 错误=${error instanceof Error ? error.message : String(error)}`
                )

                accountStats.push({
                    email: accountEmail,
                    initialPoints: 0,
                    finalPoints: 0,
                    collectedPoints: 0,
                    duration: parseFloat(durationSeconds),
                    success: false,
                    error: error instanceof Error ? error.message : String(error)
                })
            }
        }

        if (this.config.clusters <= 1 && cluster.isPrimary) {
            const totalCollectedPoints = accountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
            const totalInitialPoints = accountStats.reduce((sum, s) => sum + s.initialPoints, 0)
            const totalFinalPoints = accountStats.reduce((sum, s) => sum + s.finalPoints, 0)
            const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

            this.logger.info(
                'main',
                'RUN-END',
                `全部账户完成 | 处理账户数=${accountStats.length} | 获得积分=${totalCollectedPoints} | 原余额=${totalInitialPoints} | 现余额=${totalFinalPoints} | 运行分钟数=${totalDurationMinutes}`,
                'green'
            )

            const hadFailure = accountStats.some(s => !s.success)
            const hadIncompleteSearch = accountStats.some(s => s.searchIncomplete)
            await this.sendPushPlusSummary(accountStats, runStartTime, hadFailure)
            await this.sendServerChanSummary(accountStats, runStartTime, hadFailure)
            await this.sendClawBotSummary(accountStats, runStartTime, hadFailure)
            await flushAllWebhooks()

            if (!hadFailure && !hadIncompleteSearch) markRunSucceeded()
            process.exit(hadFailure ? 1 : 0)
        }

        return accountStats
    }

    private async gapBetweenWorkers(): Promise<void> {
        const delayMs = this.utils.randomDelay(20000, 50000)
        this.logger.debug(this.isMobile, 'FLOW', `大任务间隔等待 | ${Math.round(delayMs / 1000)}秒`)
        await this.utils.wait(delayMs)
    }

    private async waitBeforeNextAccount(nextEmail?: string): Promise<void> {
        const { min, max } = this.config.accountDelay
        const minMs = typeof min === 'number' ? min : this.utils.stringToNumber(min)
        const maxMs = typeof max === 'number' ? max : this.utils.stringToNumber(max)

        if (minMs < 0 || maxMs < 0 || maxMs < minMs) {
            throw new Error('accountDelay must use non-negative values with max greater than or equal to min')
        }

        const delayMs = this.utils.randomNumber(Math.ceil(minMs), Math.floor(maxMs))
        this.logger.info(
            'main',
            'ACCOUNT-DELAY',
            `等待 ${(delayMs / 1000).toFixed(1)} 秒后开始下一个账户${
                nextEmail ? ` (${nextEmail})` : ''
            }`
        )
        await this.utils.wait(delayMs)
    }

    async createDesktopSession(account: Account): Promise<BrowserSession> {
        const session = await this.browserFactory.createBrowser(account)
        try {
            this.mainDesktopPage = await session.context.newPage()
            this.fingerprintDesktop = session.fingerprint

            this.logger.info(this.isMobile, 'BROWSER', `桌面浏览器已启动 | ${account.email}`)

            await this.login.login(this.mainDesktopPage, account)
            await this.browser.func.checkpointActiveSession('LOGIN-CHECKPOINT')
            this.cookies.desktop = await session.context.cookies()

            return session
        } catch (error) {
            await this.browser.func.closeBrowser(session.context, account.email, false).catch(() => {})
            throw error
        }
    }

    private async withMobileReactContextPreserved<T>(action: () => Promise<T>): Promise<T> {
        const savedNextActions = { ...this.nextActions }
        const savedNextRouterStateTree = this.nextRouterStateTree
        const savedReactSnapshot = this.reactSnapshot
        const savedDeploymentId = this.browser.func.getRewardsDeploymentId()
        const hadMobileState =
            Boolean(savedReactSnapshot) || Object.keys(savedNextActions).length > 0 || Boolean(savedDeploymentId)

        try {
            return await action()
        } finally {
            if (hadMobileState) {
                this.nextActions = savedNextActions
                this.nextRouterStateTree = savedNextRouterStateTree
                this.reactSnapshot = savedReactSnapshot
                this.browser.func.setRewardsDeploymentId(savedDeploymentId)
            }
        }
    }

    async Main(account: Account): Promise<AccountRunResult> {
        const accountEmail = account.email
        this.logger.info('main', 'FLOW', `开始为 ${accountEmail} 创建会话`)

        this.accessToken = ''
        this.cookies = { mobile: [], desktop: [] }
        this.fingerprintMobile = undefined
        this.fingerprintDesktop = undefined
        this.nextActions = {}
        this.nextRouterStateTree = ''
        this.reactSnapshot = null
        this.reactSnapshots = { mobile: null, desktop: null }
        this.searchTopicsCache = null
        this.searchIncompleteForCurrentAccount = false
        this.handledPunchCardParentIds.clear()
        this.handledPunchCardChildIds.clear()
        this.contextRefreshInFlight = { mobile: null, desktop: null }
        this.browser.func.resetAccountState()

        const apiSearch = this.config.experimental.apiSearch
        const apiSearchOnBing = this.config.experimental.apiSearchOnBing
        const fullApi = apiSearch && (apiSearchOnBing || !this.config.activities.searchOnBing)
        const needsAppActivities =
            this.config.workers.doDailyCheckIn ||
            this.config.workers.doAppPromotions ||
            this.config.workers.doReadToEarn
        const needsAppAccessToken = this.config.experimental.edgeBrowsing || needsAppActivities

        let mobileSession: BrowserSession | null = null
        let desktopSession: BrowserSession | null = null
        let mobileLoggedIn = false
        let desktopLoggedIn = false
        const edgeBrowsingController = new AbortController()
        let edgeBrowsingTask: Promise<void> | null = null
        let edgeBrowsingFinished = false

        const closeMobileSession = async (persistSession = mobileLoggedIn): Promise<void> => {
            const session = mobileSession
            if (!session) return
            mobileSession = null

            await executionContext.run({ isMobile: true, account }, async () => {
                if (persistSession) {
                    await this.browser.func.checkpointActiveSession('PRE-BROWSER-CLOSE')
                }
                await this.browser.func.closeBrowser(session.context, accountEmail, persistSession)
            })
        }

        const closeDesktopSession = async (persistSession = desktopLoggedIn): Promise<void> => {
            const session = desktopSession
            if (!session) return
            desktopSession = null
            desktopLoggedIn = false

            await executionContext.run({ isMobile: false, account }, async () => {
                if (persistSession) {
                    await this.browser.func.checkpointActiveSession('PRE-BROWSER-CLOSE')
                }
                await this.browser.func.closeBrowser(session.context, accountEmail, persistSession)
            })
        }

        try {
            return await executionContext.run({ isMobile: true, account }, async () => {
                mobileSession = await this.browserFactory.createBrowser(account)
                const initialContext: BrowserContext = mobileSession.context
                this.mainMobilePage = await initialContext.newPage()

                this.logger.info('main', 'BROWSER', `移动浏览器已启动 | ${accountEmail}`)

                await this.login.login(this.mainMobilePage, account)
                mobileLoggedIn = true

                if (needsAppAccessToken) {
                    try {
                        this.accessToken = await this.login.getAppAccessToken(this.mainMobilePage, accountEmail)
                    } catch (error) {
                        this.logger.error(
                            'main',
                            'FLOW',
                            `获取移动端访问令牌失败: ${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                    }
                }

                await this.browser.func.checkpointActiveSession('LOGIN-CHECKPOINT')
                this.cookies.mobile = await initialContext.cookies()
                this.fingerprintMobile = mobileSession.fingerprint

                // 桌面会话预热：登录完立即保存并关闭，把需要人工批准的桌面登录
                // 挪到运行开头（紧跟移动端批准之后）；后续桌面阶段从 SQLite 恢复会话，不再触发批准
                const prewarmDesktop =
                    this.config.prewarmDesktopLogin &&
                    (this.config.workers.doPunchCards ||
                        this.config.workers.doVisualSearch ||
                        (this.config.workers.doDesktopSearch && !apiSearch))

                if (prewarmDesktop) {
                    try {
                        await this.withMobileReactContextPreserved(async () => {
                            await executionContext.run({ isMobile: false, account }, async () => {
                                desktopSession = await this.createDesktopSession(account)
                                desktopLoggedIn = true
                            })
                            await closeDesktopSession(true)
                        })
                        this.logger.info(
                            'main',
                            'FLOW',
                            '桌面会话预热完成 | 后续桌面阶段将直接复用已保存会话'
                        )
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'FLOW',
                            `桌面会话预热失败，将在桌面阶段重试登录 | 原因=${
                                error instanceof Error ? error.message : String(error)
                            }`
                        )
                    }
                }

                if (fullApi) {
                    await closeMobileSession(true)
                    this.logger.info(
                        'main',
                        'FLOW',
                        '移动端登录浏览器已关闭；继续使用已保存的会话和 HTTP 请求'
                    )
                }

                const data: DashboardData = await this.browser.func.getDashboardData()
                const hasBotScoreWarning =
                    Array.isArray(data.dashboard.userWarnings) &&
                    data.dashboard.userWarnings.some(warning => warning?.name === 'Fraud_UserWarning_BotScore_UX')

                if (hasBotScoreWarning) {
                    const availablePoints = data.dashboard.userStatus.availablePoints ?? 0

                    if (!this.config.contintueOnBotWarning) {
                        this.logger.warn(
                            'main',
                            'BOT-WARNING',
                            `Microsoft Rewards 报告 ${accountEmail} 存在机器人评分警告（Fraud_UserWarning_BotScore_UX）。` +
                                '为安全起见将跳过该账户。建议暂停该账户的自动化并等待几天。' +
                                '如仍要继续（不推荐），可设置 "contintueOnBotWarning": true。'
                        )

                        return {
                            initialPoints: availablePoints,
                            collectedPoints: 0,
                            skippedForBotWarning: true
                        }
                    }

                    this.logger.warn(
                        'main',
                        'BOT-WARNING',
                        `Microsoft Rewards 报告 ${accountEmail} 存在机器人评分警告（Fraud_UserWarning_BotScore_UX），但 contintueOnBotWarning=true。` +
                            '按配置继续运行（不推荐）；等待几天才是首选做法。'
                    )
                }

                const profileCountry = normalizeCountry(data.dashboard.userProfile.attributes.country)

                if (account.geoLocale === 'auto') {
                    if (profileCountry) {
                        saveResolvedRegion(this.config.sessionPath, accountEmail, profileCountry)
                    } else {
                        this.logger.warn(
                            'main',
                            'GEO-LOCALE',
                            `Microsoft 个人资料返回了无效的国家/地区；保留 ${
                                this.accountLocale.country ?? 'US fallback'
                            }`
                        )
                    }
                }

                this.accountLocale = resolveAccountLocale(account, profileCountry ?? this.accountLocale.country)
                this.userData.langCode = this.accountLocale.language
                this.userData.geoLocale = this.accountLocale.country ?? 'US'
                this.http.setDefaultHeaders({
                    'Accept-Language': this.accountLocale.acceptLanguage
                })

                let appData: AppDashboardData | null = null

                if (this.accessToken && needsAppActivities && this.config.workers.doAppPromotions) {
                    try {
                        appData = await this.browser.func.getAppDashboardData()
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'LOGIN-APP',
                            `App 仪表板暂不可用 - 本次将跳过应用推广（不影响签到/读文与 Edge 浏览） | 信息=${error instanceof Error ? error.message : String(error)}`
                        )
                        appData = null
                    }
                }

                this.userData.initialPoints = data.dashboard.userStatus.availablePoints
                this.userData.currentPoints = data.dashboard.userStatus.availablePoints
                const initialPoints = this.userData.initialPoints ?? 0

                const browserEarnable = await this.browser.func.getBrowserEarnablePoints(data)
                let appEarnable: AppEarnablePoints | null = null

                if (this.accessToken && needsAppActivities) {
                    try {
                        appEarnable = await this.browser.func.getAppEarnablePoints()
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'LOGIN-APP',
                            `App 可赚积分预估查询失败（不影响后续 App 活动执行） | 信息=${error instanceof Error ? error.message : String(error)}`
                        )
                    }
                }

                const appAvailable = Boolean(this.accessToken)

                this.logger.info(
                    'main',
                    'POINTS',
                    `今日可赚取 | 移动端: ${browserEarnable.mobileSearchPoints} | 浏览器: ${
                        browserEarnable.desktopSearchPoints
                    } | App: ${appEarnable?.totalEarnablePoints ?? 0} | ${accountEmail} | locale: ${this.accountLocale.locale}`
                )

                const parallel = this.config.searchSettings.parallelSearching
                const doBonus = this.config.workers.doBonusSearches
                const doVisualSearch = this.config.workers.doVisualSearch

                let mobilePoints = 0
                let desktopPoints = 0
                let bonusPoints = 0

                if (this.config.experimental.edgeBrowsing) {
                    edgeBrowsingTask = this.activities
                        .doEdgeBrowsing(data, edgeBrowsingController.signal)
                        .catch(error => {
                            this.logger.error(
                                this.isMobile,
                                'EDGE-BROWSING',
                                `意外的后台任务失败 | 信息=${
                                    error instanceof Error ? error.message : String(error)
                                }`
                            )
                        })
                        .finally(() => {
                            edgeBrowsingFinished = true
                        })
                }

                if (fullApi) {
                    if (this.config.ensureStreakProtection) {
                        await this.activities.doEnsureStreakProtection()
                    }
                    if (this.config.workers.doPunchCards) {
                        if (await this.activities.doPunchCardsMobile(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (this.config.workers.doActivateSearchPerk) {
                        if (await this.activities.doActivateSearchPerk(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }

                    const plan = await this.searchManager.getSearchPoints()
                    const doMobileSearch = plan.doMobile
                    const doDesktopSearch = plan.doDesktop
                    const desktopBrowserNeeded = this.config.workers.doPunchCards || doVisualSearch

                    if (doDesktopSearch && !desktopBrowserNeeded) {
                        this.cookies.desktop = [...this.cookies.mobile]
                        this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
                    }

                    if (desktopBrowserNeeded) {
                        await this.withMobileReactContextPreserved(async () => {
                            await executionContext.run({ isMobile: false, account }, async () => {
                                desktopSession = await this.createDesktopSession(account)
                                desktopLoggedIn = true
                                if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                                if (doVisualSearch) await this.activities.doVisualSearch(data)
                            })
                            await closeDesktopSession(true)
                        })
                    }

                    if (this.config.workers.doDailySet) {
                        if (await this.activities.doDailySet(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (this.config.workers.doMorePromotions) {
                        if (await this.activities.doMorePromotions(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (appAvailable && this.config.workers.doDailyCheckIn) {
                        if (await this.activities.doDailyCheckIn()) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (appAvailable && this.config.workers.doAppPromotions && appData) {
                        if (await this.activities.doAppPromotions(appData)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (appAvailable && this.config.workers.doReadToEarn) {
                        if (await this.activities.doReadToEarn()) {
                            await this.gapBetweenWorkers()
                        }
                    }

                    if (doMobileSearch) mobilePoints = await this.searchManager.searchMobile(account)
                    if (doBonus) bonusPoints = await this.searchManager.bonusMobile(account)
                    if (doDesktopSearch) desktopPoints = await this.searchManager.searchDesktop(account)
                } else {
                    if (this.config.ensureStreakProtection) {
                        await this.activities.doEnsureStreakProtection()
                    }
                    if (this.config.workers.doDailySet) {
                        if (await this.activities.doDailySet(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (this.config.workers.doActivateSearchPerk) {
                        if (await this.activities.doActivateSearchPerk(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    if (this.config.workers.doMorePromotions) {
                        if (await this.activities.doMorePromotions(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }
                    const deferredAppTasks: Array<{ name: string; run: () => Promise<boolean> }> = []
                    const canDeferAppTasks =
                        !parallel &&
                        !apiSearch &&
                        appAvailable &&
                        this.config.workers.doDesktopSearch &&
                        browserEarnable.desktopSearchPoints > 0

                    const runDeferredAppTask = async (task: { name: string; run: () => Promise<boolean> }): Promise<boolean> => {
                        return await executionContext.run({ isMobile: true, account }, async () => {
                            try {
                                return await task.run()
                            } catch (error) {
                                this.logger.warn(
                                    true,
                                    'FLOW',
                                    `延迟 App 任务「${task.name}」执行失败: ${error instanceof Error ? error.message : String(error)}`
                                )
                                return false
                            }
                        })
                    }

                    if (canDeferAppTasks) {
                        if (this.config.workers.doDailyCheckIn) {
                            deferredAppTasks.push({
                                name: '每日签到',
                                run: () => this.activities.doDailyCheckIn()
                            })
                        }
                        if (this.config.workers.doAppPromotions && appData) {
                            const appDashboard = appData
                            deferredAppTasks.push({
                                name: '应用推广',
                                run: () => this.activities.doAppPromotions(appDashboard)
                            })
                        }
                        if (this.config.workers.doReadToEarn) {
                            deferredAppTasks.push({
                                name: '读文赚积分',
                                run: () => this.activities.doReadToEarn()
                            })
                        }
                    }

                    const drainDeferredAppTasks = async (budgetMs?: number): Promise<number> => {
                        let executed = 0
                        const startedAt = Date.now()

                        while (deferredAppTasks.length > 0) {
                            if (budgetMs !== undefined && executed > 0 && Date.now() - startedAt >= budgetMs) {
                                break
                            }
                            const nextTask = deferredAppTasks.shift()!
                            const ran = await runDeferredAppTask(nextTask)
                            if (!ran) {
                                continue
                            }
                            executed++

                            if (deferredAppTasks.length > 0) {
                                if (budgetMs !== undefined) {
                                    const remaining = budgetMs - (Date.now() - startedAt)
                                    if (remaining <= 15_000) break
                                    const shortGap = Math.min(this.utils.randomDelay(15_000, 35_000), remaining - 5_000)
                                    if (shortGap > 0) await this.utils.wait(shortGap)
                                } else {
                                    await this.gapBetweenWorkers()
                                }
                            }
                        }

                        return executed
                    }

                    if (deferredAppTasks.length > 0) {
                        this.logger.info(
                            'main',
                            'FLOW',
                            `已将 ${deferredAppTasks.length} 项移动端 App 任务（${deferredAppTasks.map(t => t.name).join('、')}）预留为桌面搜索冷却静默期穿插执行（若未触发冷却则在搜索结束后补齐）`
                        )
                    } else {
                        if (appAvailable && this.config.workers.doDailyCheckIn) {
                            if (await this.activities.doDailyCheckIn()) {
                                await this.gapBetweenWorkers()
                            }
                        }
                        if (appAvailable && this.config.workers.doAppPromotions && appData) {
                            if (await this.activities.doAppPromotions(appData)) {
                                await this.gapBetweenWorkers()
                            }
                        }
                        if (appAvailable && this.config.workers.doReadToEarn) {
                            if (await this.activities.doReadToEarn()) {
                                await this.gapBetweenWorkers()
                            }
                        }
                    }
                    if (this.config.workers.doPunchCards) {
                        if (await this.activities.doPunchCardsMobile(data)) {
                            await this.gapBetweenWorkers()
                        }
                    }

                    try {
                        const plan = await this.searchManager.getSearchPoints()
                        const doMobileSearch = plan.doMobile
                        const doDesktopSearch = plan.doDesktop

                        const desktopBrowserNeeded =
                            this.config.workers.doPunchCards || doVisualSearch || (doDesktopSearch && !apiSearch)

                        if (apiSearch && doDesktopSearch && !desktopBrowserNeeded) {
                            this.cookies.desktop = [...this.cookies.mobile]
                            this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
                        }

                        if (parallel && !apiSearch && doMobileSearch && doDesktopSearch) {
                            await executionContext.run({ isMobile: false, account }, async () => {
                                desktopSession = await this.createDesktopSession(account)
                                desktopLoggedIn = true
                                if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                                if (doVisualSearch) await this.activities.doVisualSearch(data)
                            })

                            const parallelAbort = new AbortController()
                            const mobileWork = async (): Promise<[number, number]> => {
                                try {
                                    const searchPoints = await this.searchManager.searchMobile(
                                        account,
                                        parallelAbort.signal
                                    )
                                    const extraPoints =
                                        doBonus && !parallelAbort.signal.aborted
                                            ? await this.searchManager.bonusMobile(account, parallelAbort.signal)
                                            : 0
                                    return [searchPoints, extraPoints]
                                } catch (error) {
                                    parallelAbort.abort()
                                    throw error
                                } finally {
                                    await closeMobileSession()
                                }
                            }
                            const desktopWork = async (): Promise<number> => {
                                try {
                                    return await this.searchManager.searchDesktop(account, parallelAbort.signal)
                                } catch (error) {
                                    parallelAbort.abort()
                                    throw error
                                } finally {
                                    await closeDesktopSession()
                                }
                            }

                            const [mobileOutcome, desktopOutcome] = await Promise.allSettled([
                                mobileWork(),
                                desktopWork()
                            ])
                            if (mobileOutcome.status === 'fulfilled') {
                                ;[mobilePoints, bonusPoints] = mobileOutcome.value
                            }
                            if (desktopOutcome.status === 'fulfilled') {
                                desktopPoints = desktopOutcome.value
                            }
                            if (mobileOutcome.status === 'rejected') throw mobileOutcome.reason
                            if (desktopOutcome.status === 'rejected') throw desktopOutcome.reason
                        } else {
                            if (apiSearch) await closeMobileSession()

                            if (doMobileSearch) mobilePoints = await this.searchManager.searchMobile(account)
                            if (doBonus) bonusPoints = await this.searchManager.bonusMobile(account)

                            if (!apiSearch) await closeMobileSession()

                            if (desktopBrowserNeeded) {
                                await executionContext.run({ isMobile: false, account }, async () => {
                                    desktopSession = await this.createDesktopSession(account)
                                    desktopLoggedIn = true

                                    if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                                    if (doVisualSearch) await this.activities.doVisualSearch(data)
                                    if (doDesktopSearch && !apiSearch) {
                                        if (deferredAppTasks.length > 0) {
                                            this.cooldownWorkHandler = budgetMs => drainDeferredAppTasks(budgetMs)
                                        }
                                        try {
                                            desktopPoints = await this.searchManager.searchDesktop(account)
                                        } finally {
                                            this.cooldownWorkHandler = null
                                        }
                                    }
                                })
                                await closeDesktopSession()
                            }

                            if (doDesktopSearch && apiSearch) {
                                desktopPoints = await this.searchManager.searchDesktop(account)
                            }
                        }
                    } finally {
                        this.cooldownWorkHandler = null
                        if (deferredAppTasks.length > 0 && this.accessToken) {
                            this.logger.info(
                                'main',
                                'FLOW',
                                `搜索阶段已结束，开始补齐剩余 ${deferredAppTasks.length} 项待办 App 任务（${deferredAppTasks.map(t => t.name).join('、')}）`
                            )
                            await drainDeferredAppTasks().catch(err => {
                                this.logger.warn(
                                    'main',
                                    'FLOW',
                                    `补齐延迟 App 任务时发生异常: ${err instanceof Error ? err.message : String(err)}`
                                )
                            })
                        }
                    }
                }

                this.logger.info(
                    'main',
                    'SEARCH-MANAGER',
                    `搜索汇总 | 移动端=${mobilePoints} | 桌面端=${desktopPoints} | 额外=${bonusPoints} | 总计=${
                        mobilePoints + desktopPoints + bonusPoints
                    }`
                )

                if (edgeBrowsingTask) {
                    if (!edgeBrowsingFinished) {
                        this.logger.info(
                            this.isMobile,
                            'EDGE-BROWSING',
                            '前台活动已完成；正在等待后台 Edge 浏览活动'
                        )
                    }
                    await edgeBrowsingTask
                    edgeBrowsingTask = null
                }

                if (this.config.workers.doClaimBonusPoints) {
                    await this.gapBetweenWorkers()
                    await this.activities.doClaimBonusPoints()
                }

                let finalPoints = this.userData.currentPoints ?? initialPoints
                try {
                    finalPoints = await this.browser.func.getCurrentPoints()
                    this.userData.currentPoints = finalPoints
                } catch (error) {
                    this.logger.warn(
                        'main',
                        'FLOW',
                        `最终余额查询失败，回退使用当前已记录余额=${finalPoints} | 原因=${error instanceof Error ? error.message : String(error)}`
                    )
                }
                const collectedPoints = finalPoints - initialPoints

                this.logger.info(
                    'main',
                    'FLOW',
                    `积分已收集 | 获得积分=${collectedPoints} | 现余额=${finalPoints} | 账户=${accountEmail}`
                )

                return {
                    initialPoints,
                    collectedPoints: collectedPoints || 0,
                    hasIncompleteSearch: this.searchIncompleteForCurrentAccount
                }
            })
        } finally {
            this.cooldownWorkHandler = null
            if (edgeBrowsingTask) {
                edgeBrowsingController.abort()
                await edgeBrowsingTask
                edgeBrowsingTask = null
            }

            if (mobileSession) {
                try {
                    await closeMobileSession(mobileLoggedIn)
                } catch (error) {
                    this.logger.debug(
                        'main',
                        'CLEANUP',
                        `移动端上下文关闭失败 | ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }

            if (desktopSession) {
                try {
                    await closeDesktopSession(desktopLoggedIn)
                } catch (error) {
                    this.logger.debug(
                        'main',
                        'CLEANUP',
                        `桌面端上下文关闭失败 | ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }
        }
    }
}

export { executionContext }

async function main(): Promise<void> {
    checkNodeVersion()
    const rewardsBot = new MicrosoftRewardsBot()

    process.on('beforeExit', () => {
        void flushAllWebhooks()
    })
    process.on('SIGINT', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', '收到 SIGINT 信号，正在刷新并退出...')
        await flushAllWebhooks()
        process.exit(130)
    })
    process.on('SIGTERM', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', '收到 SIGTERM 信号，正在刷新并退出...')
        await flushAllWebhooks()
        process.exit(143)
    })
    process.on('uncaughtException', async error => {
        if (isBrowserClosedError(error)) {
            rewardsBot.logger.debug(
                'main',
                'UNCAUGHT-EXCEPTION',
                `忽略清理阶段良性的浏览器已关闭错误 | ${error instanceof Error ? error.message : String(error)}`
            )
            return
        }
        rewardsBot.logger.error('main', 'UNCAUGHT-EXCEPTION', error)
        await flushAllWebhooks()
        process.exit(1)
    })
    process.on('unhandledRejection', async reason => {
        if (isBrowserClosedError(reason)) {
            rewardsBot.logger.debug(
                'main',
                'UNHANDLED-REJECTION',
                `忽略清理阶段良性的浏览器已关闭拒绝 | ${reason instanceof Error ? reason.message : String(reason)}`
            )
            return
        }
        rewardsBot.logger.error('main', 'UNHANDLED-REJECTION', reason as Error)
        await flushAllWebhooks()
        process.exit(1)
    })

    try {
        await rewardsBot.initialize()
        await rewardsBot.run()
    } catch (error) {
        rewardsBot.logger.error('main', 'MAIN-ERROR', error as Error)
        await flushAllWebhooks()
        process.exitCode = 1
    }
}

main().catch(async error => {
    console.error('[MAIN-ERROR]', error instanceof Error ? error.stack || error.message : String(error))
    await flushAllWebhooks()
    process.exit(1)
})
