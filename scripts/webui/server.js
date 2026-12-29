import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { ProcessManager } from '../api/processManager.js'
import { parseLogLine, createRunState, applyLogToRunState, summarizeRunState } from '../api/logParser.js'
import { ACCOUNT_FIELDS, upsertAccount, deleteAccount, readEnvLines } from '../api/envEditor.js'
import { validateConfig, deepMerge, readConfig, writeConfigAtomic } from '../api/configEditor.js'
import { listStoredSessions, deleteStoredSessions, pruneStoredSessions } from '../api/sessionStore.js'
import { resolveRunCommand } from '../api/runCommand.js'
import { getProjectRoot, loadConfigSafe, parseArgs, redactSecrets, stripRedactedSecrets } from '../api/lib.js'
import {
    todayKey,
    pruneOldLogs,
    pruneOldDiagnostics,
    getGuardLogPath,
    getActiveAccounts,
    readRawEnvMap,
    buildRunEnvForSlots,
    buildProxyUrlFromAccount,
    resolveAccountExpectedCountry,
    readActiveRunLock,
    acquireRunLock,
    updateRunLock,
    releaseRunLock,
    stopExternalGuard,
    stopProcessTree,
    loadGuardConfig,
    saveGuardConfig,
    getCompletionState,
    markAccountCompletedToday,
    syncGlobalLastSuccess,
    clearGlobalLastSuccessIfToday,
    clearCompletedToday,
    checkExitIp,
    evaluateGuard
} from '../guard/daily-guard.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = getProjectRoot(__dirname)
const ENV_PATH = path.join(PROJECT_ROOT, '.env')
const HTML_PATH = path.join(__dirname, 'index.html')
const TASK_NAME = 'MicrosoftRewardsDailyGuard'

// 首次从公开仓库克隆运行时，自动由示例模板初始化本地 config.json 与 guard-config.json
function ensureLocalConfigFiles() {
    const pairs = [
        ['config.json', 'config.example.json'],
        ['guard-config.json', 'guard-config.example.json']
    ]
    for (const [target, example] of pairs) {
        const dst = path.join(PROJECT_ROOT, target)
        const src = path.join(PROJECT_ROOT, example)
        if (!fs.existsSync(dst) && fs.existsSync(src)) {
            try {
                fs.copyFileSync(src, dst)
            } catch {}
        }
    }
}
ensureLocalConfigFiles()
try {
    pruneOldLogs(PROJECT_ROOT, 14)
    pruneOldDiagnostics(PROJECT_ROOT, 14, 20)
    // 启动时仅在无后台任务持锁时清理会话库，避免与正在登录/运行的计划任务并发写冲突
    if (!readActiveRunLock(PROJECT_ROOT)) {
        pruneStoredSessions(PROJECT_ROOT, loadConfigSafe(PROJECT_ROOT)?.data?.sessionPath || 'sessions')
    }
} catch {}

const cliArgs = parseArgs(process.argv.slice(2), { boolean: ['help'] })
const HOST = '127.0.0.1'
const parsedPort = Number(cliArgs.port)
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 3010
const ALLOWED_HOSTS = new Set([
    `127.0.0.1:${PORT}`,
    `localhost:${PORT}`,
    `[::1]:${PORT}`,
    ...(PORT === 80 ? ['127.0.0.1', 'localhost', '[::1]'] : [])
])
const ALLOWED_ORIGINS = new Set([
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
    `http://[::1]:${PORT}`
])
const CONSOLE_HEADER_NAME = 'x-mr-console'
const SESSION_COOKIE_NAME = 'mr_console_token'
const SESSION_TOKEN = randomBytes(16).toString('hex')
const MAX_SSE_CLIENTS = 16
const GUARD_LOG_READ_CHUNK_BYTES = 512 * 1024
const CSP_HEADER_VALUE = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
].join('; ')

for (const stream of [process.stdout, process.stderr]) {
    stream?.on?.('error', err => {
        if (err?.code === 'EPIPE') return
    })
}

function createAsyncQueue() {
    let chain = Promise.resolve()
    return fn => {
        const next = chain.then(() => fn(), () => fn())
        chain = next.catch(() => {})
        return next
    }
}

const runEnvWrite = createAsyncQueue()
const runConfigWrite = createAsyncQueue()
const runGuardWrite = createAsyncQueue()
let startingRun = false

let pkgVersion = '0.0.0'
try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'))
    pkgVersion = pkg.version || pkgVersion
} catch {}

const { command, args } = resolveRunCommand({ projectRoot: PROJECT_ROOT })
const pm = new ProcessManager({
    command,
    args,
    cwd: PROJECT_ROOT,
    stopTimeoutMs: 15000,
    logBufferSize: 2000,
    historySize: 20,
    name: 'Microsoft Rewards 中文控制台',
    version: pkgVersion
})

let currentConsoleRunAccounts = []
let currentConsoleRunDateKey = null

// 控制台子进程结束时：按账号精准更新今日完成状态，在持锁期内清理会话后再释放互斥锁
pm.on('exit', lastExit => {
    const runDateKey = currentConsoleRunDateKey || todayKey()
    try {
        const allAccounts = getActiveAccounts(PROJECT_ROOT)
        const summarized = summarizeRunState(pm.runState)
        const byEmail = new Map((summarized.accounts || []).map(a => [String(a.email || '').toLowerCase(), a]))
        const hasGlobalBotWarn = (pm.runState.errors || []).some(e => /Fraud_UserWarning_BotScore_UX/i.test(String(e?.message || '')))
        let marked = 0
        for (const acc of currentConsoleRunAccounts) {
            const stat = byEmail.get(acc.email.toLowerCase())
            if (stat?.success === true && stat?.skipped !== true && stat?.searchIncomplete !== true) {
                markAccountCompletedToday(PROJECT_ROOT, acc.email, {
                    dateKey: runDateKey,
                    collected: stat.collectedPoints ?? stat.live?.gained ?? 0,
                    balance: stat.finalPoints ?? stat.live?.balance ?? null
                })
                marked++
            }
        }
        const hasSearchIncomplete = currentConsoleRunAccounts.some(
            acc => byEmail.get(acc.email.toLowerCase())?.searchIncomplete === true
        )
        if (
            lastExit?.code === 0 &&
            summarized.finished === true &&
            marked === 0 &&
            currentConsoleRunAccounts.length > 0 &&
            !hasGlobalBotWarn &&
            !hasSearchIncomplete
        ) {
            for (const acc of currentConsoleRunAccounts) {
                const stat = byEmail.get(acc.email.toLowerCase())
                const hasBotWarn =
                    stat?.skipped === true ||
                    stat?.partial === true ||
                    stat?.searchIncomplete === true ||
                    stat?.success === false ||
                    /Fraud_UserWarning/i.test(String(stat?.error || ''))
                if (!hasBotWarn) {
                    markAccountCompletedToday(PROJECT_ROOT, acc.email, {
                        dateKey: runDateKey,
                        collected: stat?.live?.gained ?? 0,
                        balance: stat?.live?.balance ?? null
                    })
                }
            }
        }
        syncGlobalLastSuccess(PROJECT_ROOT, allAccounts, runDateKey)
    } catch {}
    currentConsoleRunAccounts = []
    currentConsoleRunDateKey = null
    try {
        pruneOldLogs(PROJECT_ROOT, 14)
        pruneOldDiagnostics(PROJECT_ROOT, 14, 20)
        pruneStoredSessions(PROJECT_ROOT, loadConfigSafe(PROJECT_ROOT)?.data?.sessionPath || 'sessions')
    } catch {}
    releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'console' })
    broadcastSse('status', getEffectiveStatusPayload('console-exit'))
})

let loginState = {
    running: false,
    email: null,
    platform: null,
    pid: null,
    startedAt: null,
    lastResult: null
}
let loginChild = null

// ---- 外部开机定时任务（daily-guard.js）增量日志与状态追踪 ----
const sseClients = new Set()

const guardTracker = {
    dateKey: null,
    logPath: null,
    offset: 0,
    partial: '',
    decoder: new StringDecoder('utf8'),
    seq: 0,
    logs: [],
    maxLogs: 600,
    runState: createRunState(),
    lastActiveKey: null,

    reset(dateKey, logPath) {
        this.dateKey = dateKey
        this.logPath = logPath
        this.offset = 0
        this.partial = ''
        this.decoder = new StringDecoder('utf8')
        this.logs = []
        this.runState = createRunState()
    },

    sync({ emit = false } = {}) {
        const activeLock = getExternalGuardLock()
        const dateKey = todayKey()
        const targetPath =
            activeLock?.logFile && fs.existsSync(activeLock.logFile)
                ? activeLock.logFile
                : getGuardLogPath(PROJECT_ROOT, dateKey)

        // 仅当追踪的物理日志文件路径切换时才 reset，避免 23:55 启动的任务跨零点后因 dateKey 变化导致重复重放
        if (this.logPath !== targetPath) {
            this.reset(dateKey, targetPath)
        } else {
            this.dateKey = dateKey
        }

        const newEntries = []
        let pointChanged = false

        if (fs.existsSync(targetPath)) {
            let size
            try {
                size = fs.statSync(targetPath).size
            } catch {
                size = 0
            }

            if (size < this.offset) {
                this.reset(dateKey, targetPath)
            }

            if (size > this.offset) {
                let fd = null
                try {
                    fd = fs.openSync(targetPath, 'r')
                    let rounds = 0
                    while (this.offset < size && rounds < 20) {
                        rounds++
                        const delta = size - this.offset
                        const readLen = Math.min(delta, GUARD_LOG_READ_CHUNK_BYTES)
                        const buf = Buffer.allocUnsafe(readLen)
                        const bytesRead = fs.readSync(fd, buf, 0, readLen, this.offset)
                        if (bytesRead <= 0) break
                        this.offset += bytesRead
                        const chunk = this.partial + this.decoder.write(buf.subarray(0, bytesRead))
                        const parts = chunk.split('\n')
                        this.partial = parts.pop() ?? ''

                        for (const rawLine of parts) {
                            const line = rawLine.replace(/\r$/, '')
                            if (!line.trim()) continue
                            const entry = parseLogLine(line, 'guard')
                            entry.id = `guard:${++this.seq}`
                            entry.receivedAt = new Date().toISOString()
                            this.logs.push(entry)
                            if (this.logs.length > this.maxLogs) this.logs.shift()
                            const milestone = applyLogToRunState(this.runState, entry)
                            if (milestone) pointChanged = true
                            newEntries.push(entry)
                        }
                    }
                } catch {} finally {
                    if (fd !== null) {
                        try {
                            fs.closeSync(fd)
                        } catch {}
                    }
                }
            }
        }

        const activeKey = activeLock ? `${activeLock.pid}:${activeLock.childPid || ''}` : null
        const stateChanged = activeKey !== this.lastActiveKey
        this.lastActiveKey = activeKey

        if (emit && sseClients.size > 0) {
            for (const entry of newEntries) {
                broadcastSse('log', entry, entry.id)
            }
            if (stateChanged || pointChanged) {
                broadcastSse(
                    'status',
                    getEffectiveStatusPayload(stateChanged ? 'external-guard-state' : 'external-guard-progress')
                )
            }
        }

        return { activeLock, newEntries, stateChanged, pointChanged }
    },

    getPoints(activeLock) {
        const run = summarizeRunState(this.runState)
        const accounts = run.accounts.map(a => ({
            email: a.email,
            collected: a.collectedPoints ?? a.live.gained,
            balance: a.live.balance ?? a.finalPoints ?? null,
            initialPoints: a.initialPoints,
            bySource: a.live.bySource,
            earnable: a.earnable,
            streakProtection: a.streakProtection,
            edgeBrowsing: a.edgeBrowsing,
            partial: Boolean(a.partial),
            searchIncomplete: Boolean(a.searchIncomplete),
            searchRemaining: a.searchRemaining ?? null,
            done: a.success != null,
            success: a.success,
            error: a.error
        }))

        return {
            source: activeLock ? 'guard' : 'guard-history',
            state: activeLock ? 'running' : 'idle',
            running: Boolean(activeLock),
            live: Boolean(activeLock),
            startedAt: activeLock?.startedAt ?? null,
            currentAccount: run.live.currentAccount,
            balance: run.live.currentBalance,
            collected: run.collected,
            updatedAt: run.live.updatedAt,
            finished: run.finished,
            totals: run.totals,
            accountsTotal: run.accountsTotal,
            accountsSeen: run.accountsSeen,
            accounts,
            lastExit: null
        }
    }
}

function getExternalGuardLock() {
    const lock = readActiveRunLock(PROJECT_ROOT)
    if (!lock) return null
    if (lock.source === 'guard') return lock
    if (lock.source === 'console' && lock.pid !== process.pid) return lock
    return null
}

function getEffectiveStatusPayload(reason = 'sync') {
    const pmStatus = pm.getStatus()
    const extLock = getExternalGuardLock()
    if (pmStatus.state !== 'idle') {
        return {
            reason,
            ...pmStatus,
            source: 'console',
            externalGuard: null,
            login: { ...loginState }
        }
    }
    if (extLock) {
        return {
            reason,
            ...pmStatus,
            state: 'running',
            source: extLock.source,
            pid: extLock.childPid || extLock.pid,
            guardPid: extLock.pid,
            childPid: extLock.childPid,
            startedAt: extLock.startedAt,
            externalGuard: extLock,
            run: summarizeRunState(guardTracker.runState),
            login: { ...loginState }
        }
    }
    return {
        reason,
        ...pmStatus,
        source: guardTracker.logs.length > 0 && pmStatus.logCount === 0 ? 'guard-history' : 'console',
        externalGuard: null,
        login: { ...loginState }
    }
}

function getEffectivePointsPayload() {
    const pmStatus = pm.getStatus()
    const extLock = getExternalGuardLock()
    if (pmStatus.state !== 'idle') {
        return { source: 'console', ...pm.getPoints() }
    }
    if (extLock) {
        return guardTracker.getPoints(extLock)
    }
    if (guardTracker.logs.length > 0) {
        const pmHistory = pm.getHistory()
        if (pmHistory.length === 0) {
            return guardTracker.getPoints(null)
        }
        const lastPmAt = Date.parse(pmHistory[0]?.endedAt || '') || 0
        const lastGuardLogAt = Date.parse(guardTracker.logs[guardTracker.logs.length - 1]?.receivedAt || '') || 0
        if (lastGuardLogAt > lastPmAt) {
            return guardTracker.getPoints(null)
        }
    }
    return { source: 'console', ...pm.getPoints() }
}

function broadcastSse(event, data, id = null) {
    let frame = ''
    if (id != null) frame += `id: ${id}\n`
    frame += `event: ${event}\n`
    frame += `data: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
        if (res.writableEnded || res.destroyed) {
            sseClients.delete(res)
            continue
        }
        try {
            res.write(frame)
        } catch {
            sseClients.delete(res)
        }
    }
}

const guardPollTimer = setInterval(() => {
    if (sseClients.size === 0) return
    guardTracker.sync({ emit: true })
}, 1500)
guardPollTimer.unref?.()

const ENV_ACCOUNT_LINE_RE = /^(\s*)(#\s*)?ACCOUNT_([1-9]\d*)_([A-Z0-9_]+)\s*=\s*(.*)$/
const ENV_ACCOUNT_HEADER_RE = /^\s*#\s*Account\s+\d+\b/i

function reorderAccountsInEnv(envPath, orderedSlots) {
    const activeAccounts = getActiveAccounts(PROJECT_ROOT)
    const activeSlots = activeAccounts.map(a => a.slot)
    if (activeSlots.length < 2) {
        return { changed: false, slotMap: Object.fromEntries(activeSlots.map(s => [s, s])), accounts: activeAccounts }
    }

    if (!Array.isArray(orderedSlots) || orderedSlots.length !== activeSlots.length) {
        throw Object.assign(new Error('槽位顺序列表长度与当前账号数量不一致。'), { code: 'BAD_REQUEST' })
    }
    const normalized = orderedSlots.map(Number)
    const activeSet = new Set(activeSlots)
    if (new Set(normalized).size !== activeSlots.length || normalized.some(s => !activeSet.has(s))) {
        throw Object.assign(new Error('槽位顺序列表包含无效或重复的槽位编号。'), { code: 'BAD_REQUEST' })
    }

    const alreadyOrdered = normalized.every((s, idx) => s === idx + 1)
    if (alreadyOrdered) {
        return { changed: false, slotMap: Object.fromEntries(activeSlots.map(s => [s, s])), accounts: activeAccounts }
    }

    const lines = readEnvLines(envPath)
    // 提取每个活跃旧槽位的全部非注释字段原值（100% 保留所有字段含隐藏秘密与代理配置）
    const slotFields = new Map()
    for (const s of activeSlots) slotFields.set(s, new Map())

    const headerLines = []
    const footerLines = []
    let seenFirstAccount = false

    for (const line of lines) {
        const m = ENV_ACCOUNT_LINE_RE.exec(line)
        if (m) {
            seenFirstAccount = true
            const commented = Boolean(m[2])
            const slot = Number(m[3])
            const field = m[4]
            const rawVal = m[5]
            if (activeSet.has(slot)) {
                if (!commented) slotFields.get(slot).set(field, rawVal)
                continue
            }
            // 非活跃槽位的注释模板行在重排后跳过，避免残留错位占位注释
            if (commented) continue
            footerLines.push(line)
            continue
        }
        if (ENV_ACCOUNT_HEADER_RE.test(line)) {
            seenFirstAccount = true
            continue
        }
        if (!seenFirstAccount) {
            headerLines.push(line)
        } else {
            // 丢弃账号段内部的旧字段提示注释（例如 # Optional...），保留底部 Control API 等非账号块
            if (/^\s*#\s*(Optional\.|国内账号推荐|Browser proxy)/i.test(line)) continue
            footerLines.push(line)
        }
    }

    while (headerLines.length && headerLines[headerLines.length - 1].trim() === '') headerLines.pop()
    while (footerLines.length && footerLines[0].trim() === '') footerLines.shift()
    while (footerLines.length && footerLines[footerLines.length - 1].trim() === '') footerLines.pop()

    const out = []
    if (headerLines.length) {
        out.push(...headerLines, '')
    }

    const slotMap = {}
    normalized.forEach((oldSlot, idx) => {
        const newSlot = idx + 1
        slotMap[oldSlot] = newSlot
        const fieldsMap = slotFields.get(oldSlot) || new Map()
        out.push(`# Account ${newSlot}`)

        const written = new Set()
        for (const field of ACCOUNT_FIELDS) {
            if (fieldsMap.has(field)) {
                out.push(`ACCOUNT_${newSlot}_${field}=${fieldsMap.get(field)}`)
                written.add(field)
            }
        }
        for (const [field, rawVal] of fieldsMap.entries()) {
            if (!written.has(field)) {
                out.push(`ACCOUNT_${newSlot}_${field}=${rawVal}`)
            }
        }
        out.push('')
    })

    if (footerLines.length) {
        out.push(...footerLines)
    }

    const dir = path.dirname(envPath)
    const tmp = path.join(dir, `.env.tmp-${process.pid}-${randomUUID()}`)
    const bak = path.join(dir, '.env.bak')
    if (fs.existsSync(envPath)) fs.copyFileSync(envPath, bak)
    try {
        fs.writeFileSync(tmp, out.join('\n').replace(/\n+$/, '') + '\n', 'utf8')
        try {
            fs.renameSync(tmp, envPath)
        } catch (err) {
            if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
                fs.copyFileSync(tmp, envPath)
                try {
                    fs.unlinkSync(tmp)
                } catch {}
            } else {
                throw err
            }
        }
    } catch (error) {
        try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
        } catch {}
        throw error
    }

    return { changed: true, slotMap, accounts: getActiveAccounts(PROJECT_ROOT) }
}

function getSessions() {
    const loaded = loadConfigSafe(PROJECT_ROOT)
    const sessionPath = typeof loaded?.data?.sessionPath === 'string' ? loaded.data.sessionPath : 'sessions'
    return listStoredSessions(PROJECT_ROOT, sessionPath)
}

function enrichAccounts(accounts, sessionsData, completion, guardConfig) {
    const sessionList = sessionsData?.sessions || []
    return accounts.map(acc => {
        const key = acc.email.trim().toLowerCase()
        const accSessions = sessionList.filter(s => s.email.toLowerCase() === key)
        const desktop = accSessions.find(s => s.platform === 'desktop') || null
        const mobile = accSessions.find(s => s.platform === 'mobile') || null
        const compInfo = completion?.completedMap?.[key] || null
        return {
            ...acc,
            expectedCountry: resolveAccountExpectedCountry(acc, guardConfig),
            completedToday: Boolean(compInfo),
            completedInfo: compInfo,
            sessionSummary: {
                desktopCookies: desktop?.cookieCount ?? 0,
                mobileCookies: mobile?.cookieCount ?? 0,
                hasAnySession: Boolean(
                    (desktop?.hasStorageState && (desktop?.cookieCount ?? 0) > 0) ||
                        (mobile?.hasStorageState && (mobile?.cookieCount ?? 0) > 0)
                )
            }
        }
    })
}

const POWERSHELL_BIN = (() => {
    const candidate = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
    )
    return fs.existsSync(candidate) ? candidate : 'powershell.exe'
})()

function queryScheduledTask() {
    return new Promise(resolve => {
        if (process.platform !== 'win32') {
            return resolve({ supported: false, installed: false, detail: '仅支持 Windows 任务计划程序' })
        }
        const ps = `
$t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue
if (-not $t) { '{"installed":false}'; exit 0 }
$info = Get-ScheduledTaskInfo -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue
$obj = [PSCustomObject]@{
  installed = $true
  state = [string]$t.State
  lastRunTime = if ($info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { $info.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss') } else { $null }
  lastTaskResult = $info.LastTaskResult
  delay = [string]($t.Triggers | Select-Object -First 1 -ExpandProperty Delay)
  disallowOnBatteries = [bool]$t.Settings.DisallowStartIfOnBatteries
}
$obj | ConvertTo-Json -Compress
`.trim()
        execFile(POWERSHELL_BIN, ['-NoProfile', '-Command', ps], { timeout: 6000, windowsHide: true }, (err, out) => {
            if (err) {
                return resolve({ supported: true, installed: false, error: err.message })
            }
            try {
                const parsed = JSON.parse(String(out || '').trim())
                resolve({ supported: true, ...parsed })
            } catch {
                resolve({ supported: true, installed: false })
            }
        })
    })
}

function runPowerShellScript(scriptName, extraArgs = []) {
    return new Promise((resolve, reject) => {
        const scriptPath = path.join(PROJECT_ROOT, 'scripts', 'guard', scriptName)
        if (!fs.existsSync(scriptPath)) {
            return reject(new Error(`未找到脚本文件：${scriptPath}`))
        }
        execFile(
            POWERSHELL_BIN,
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...extraArgs],
            { timeout: 15000, windowsHide: true },
            (err, stdout, stderr) => {
                if (err) {
                    return reject(new Error((stderr || stdout || err.message || '').trim()))
                }
                resolve((stdout || '').trim())
            }
        )
    })
}

function sendJson(res, status, obj) {
    if (res.writableEnded || res.destroyed) return
    const body = JSON.stringify(obj)
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
    })
    res.end(body)
}

function parseOriginSafe(value) {
    if (!value) return null
    try {
        return new URL(String(value)).origin.toLowerCase()
    } catch {
        return null
    }
}

function parseCookies(cookieHeader) {
    const map = {}
    if (!cookieHeader) return map
    for (const part of String(cookieHeader).split(';')) {
        const eq = part.indexOf('=')
        if (eq <= 0) continue
        const key = part.slice(0, eq).trim()
        const val = part.slice(eq + 1).trim()
        if (key) map[key] = val
    }
    return map
}

function isValidSessionCookie(req) {
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[SESSION_COOKIE_NAME]
    if (!token || typeof token !== 'string') return false
    const a = Buffer.from(token, 'utf8')
    const b = Buffer.from(SESSION_TOKEN, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
}

function validateLocalRequest(req, method, pathname) {
    // 1. 严格校验 Host 头，防御 DNS Rebinding 攻击
    const hostHeader = String(req.headers.host || '').trim().toLowerCase()
    if (!hostHeader || !ALLOWED_HOSTS.has(hostHeader)) {
        return { ok: false, status: 403, error: '拒绝非本机回环的 Host 请求头' }
    }

    // 2. 若携带 Origin（含 sandbox iframe 的 Origin: null），必须精确命中本机同源
    const originHeader = req.headers.origin ? String(req.headers.origin).trim().toLowerCase() : ''
    if (originHeader && !ALLOWED_ORIGINS.has(originHeader)) {
        return { ok: false, status: 403, error: '拒绝跨站 Origin 请求' }
    }

    // 3. 若浏览器附带 Sec-Fetch-Site，拒绝跨站访问任意 /api/* 接口
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase()
    if (pathname.startsWith('/api/') && secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return { ok: false, status: 403, error: '拒绝跨站浏览器请求' }
    }

    // 4. 除 /api/health 外，所有 /api/* 请求强校验同源 HttpOnly 会话 Cookie，且非 SSE 强校验自定义头
    if (pathname.startsWith('/api/')) {
        const isHealth = pathname === '/api/health' && (method === 'GET' || method === 'HEAD')
        if (!isHealth) {
            if (!isValidSessionCookie(req)) {
                return {
                    ok: false,
                    status: 403,
                    code: 'SESSION_EXPIRED',
                    error: '缺少或无效的本地会话令牌，请刷新控制台页面'
                }
            }
            const isSse = pathname === '/api/events' && (method === 'GET' || method === 'HEAD')
            if (!isSse && String(req.headers[CONSOLE_HEADER_NAME] || '').trim() !== '1') {
                return { ok: false, status: 403, error: '缺少控制台同源校验头，已拦截可疑请求' }
            }
        }
    }

    // 5. 所有非 GET/HEAD 请求：阻断跨站 no-cors / 表单简单 POST CSRF
    if (method !== 'GET' && method !== 'HEAD') {
        if (method === 'OPTIONS') {
            return { ok: false, status: 403, error: '不支持跨域预检请求' }
        }
        if (secFetchSite && secFetchSite !== 'same-origin') {
            return { ok: false, status: 403, error: '写接口仅允许控制台同源页面调用' }
        }
        if (!originHeader && req.headers.referer) {
            const refOrigin = parseOriginSafe(req.headers.referer)
            if (!refOrigin || !ALLOWED_ORIGINS.has(refOrigin)) {
                return { ok: false, status: 403, error: '拒绝非同源 Referer 写请求' }
            }
        }
        if (String(req.headers[CONSOLE_HEADER_NAME] || '').trim() !== '1') {
            return { ok: false, status: 403, error: '缺少控制台同源校验头，已拦截可疑写请求' }
        }
        const contentType = String(req.headers['content-type'] || '').trim().toLowerCase()
        const contentLength = Number(req.headers['content-length'] || 0)
        const hasBody = (Number.isFinite(contentLength) && contentLength > 0) || Boolean(req.headers['transfer-encoding'])
        if (contentType && !contentType.startsWith('application/json')) {
            return { ok: false, status: 415, error: '写接口仅接受 application/json 请求体' }
        }
        if (hasBody && !contentType) {
            return { ok: false, status: 415, error: '缺少 application/json Content-Type 请求头' }
        }
    }

    return { ok: true }
}

async function readJsonBody(req, limitBytes = 1_000_000) {
    return new Promise((resolve, reject) => {
        let size = 0
        let settled = false
        const chunks = []
        const fail = err => {
            if (settled) return
            settled = true
            reject(err)
        }
        const ok = val => {
            if (settled) return
            settled = true
            resolve(val)
        }
        req.on('data', chunk => {
            if (settled) return
            size += chunk.length
            if (size > limitBytes) {
                fail(Object.assign(new Error('请求体过大'), { code: 'PAYLOAD_TOO_LARGE' }))
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => {
            if (settled) return
            const raw = Buffer.concat(chunks).toString('utf8').trim()
            if (!raw) return ok({})
            try {
                const parsed = JSON.parse(raw)
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return fail(Object.assign(new Error('请求体必须是 JSON 对象'), { code: 'BAD_REQUEST' }))
                }
                ok(parsed)
            } catch {
                fail(Object.assign(new Error('JSON 格式错误'), { code: 'BAD_REQUEST' }))
            }
        })
        req.on('aborted', () => fail(Object.assign(new Error('请求连接已中止'), { code: 'BAD_REQUEST' })))
        req.on('close', () => {
            if (!settled) fail(Object.assign(new Error('请求连接提前关闭'), { code: 'BAD_REQUEST' }))
        })
        req.on('error', err => fail(err))
    })
}

function emitLoginEvent() {
    broadcastSse('status', getEffectiveStatusPayload('login-state'))
}

function startManualLogin({ email, platform = 'both', fresh = false }) {
    if (startingRun) {
        throw Object.assign(new Error('任务正在启动校验中，请稍后再试。'), { code: 'CONFLICT' })
    }
    const extLock = getExternalGuardLock()
    if (extLock) {
        throw Object.assign(
            new Error(
                `检测到开机定时任务正在后台运行（PID ${extLock.childPid || extLock.pid}），请等待结束或先停止任务后再执行手动登录。`
            ),
            { code: 'CONFLICT' }
        )
    }
    if (pm.getStatus().state !== 'idle') {
        throw Object.assign(new Error('任务正在运行中，请先停止任务再执行手动登录。'), { code: 'CONFLICT' })
    }
    if (loginState.running) {
        throw Object.assign(new Error('已有手动登录窗口正在打开，请先完成或关闭该窗口。'), { code: 'CONFLICT' })
    }

    const lockRes = acquireRunLock({
        projectRoot: PROJECT_ROOT,
        source: 'console',
        pid: process.pid,
        logFile: null
    })
    if (!lockRes.acquired) {
        const holderPid = lockRes.existing?.childPid || lockRes.existing?.pid || '未知'
        throw Object.assign(new Error(`检测到后台已有任务正在运行（PID ${holderPid}），请稍后再执行手动登录。`), {
            code: 'CONFLICT'
        })
    }

    const scriptPath = path.join(PROJECT_ROOT, 'scripts', 'main', 'manualLogin.js')
    const spawnArgs = [scriptPath, '--email', email, '--platform', platform]
    if (fresh) spawnArgs.push('--fresh')

    const env = {}
    for (const [k, v] of Object.entries(process.env)) {
        if (!/^ACCOUNT_\d+_/.test(k)) env[k] = v
    }
    env.FORCE_COLOR = '0'
    env.NO_COLOR = '1'

    let child
    try {
        child = spawn(process.execPath, spawnArgs, {
            cwd: PROJECT_ROOT,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        })
    } catch (err) {
        releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'console' })
        throw err
    }

    if (child.pid) {
        updateRunLock({ childPid: child.pid }, { projectRoot: PROJECT_ROOT, expectedPid: process.pid })
    }

    loginChild = child
    loginState = {
        running: true,
        email,
        platform,
        pid: child.pid ?? null,
        startedAt: new Date().toISOString(),
        lastResult: null
    }

    pm.note(
        'info',
        `[手动登录] 正在为 ${email} 打开浏览器（平台=${platform}），请在弹出窗口完成登录并在 Rewards 页面停留 5 秒...`
    )
    emitLoginEvent()

    const pump = (stream, defaultLevel) => {
        let buf = ''
        stream?.on('data', chunk => {
            buf += chunk.toString('utf8')
            let idx
            while ((idx = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, idx).replace(/\r$/, '').trim()
                buf = buf.slice(idx + 1)
                if (!line) continue
                const level = /ERROR|failed/i.test(line) ? 'error' : /WARN/i.test(line) ? 'warn' : defaultLevel
                pm.note(level, `[手动登录] ${line}`)
            }
        })
    }

    pump(child.stdout, 'info')
    pump(child.stderr, 'warn')

    let finalized = false
    const finishLogin = (ok, code, errMsg = null) => {
        if (finalized) return
        finalized = true
        loginState = {
            ...loginState,
            running: false,
            pid: null,
            lastResult: {
                ok,
                code,
                ...(errMsg ? { error: errMsg } : {}),
                finishedAt: new Date().toISOString()
            }
        }
        loginChild = null
        releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'console' })
        pm.note(
            ok ? 'info' : 'error',
            ok
                ? `[手动登录] ${email} 会话保存成功！以后运行将自动复用本地免密会话。`
                : `[手动登录] ${email} 未完成登录（${errMsg ? `启动异常: ${errMsg}` : `退出码 ${code}`}），可重新点击尝试。`
        )
        emitLoginEvent()
    }

    child.once('error', err => {
        finishLogin(false, null, err instanceof Error ? err.message : String(err))
    })
    child.once('exit', code => {
        finishLogin(code === 0, code)
    })

    return { ...loginState }
}

function handleSse(req, res) {
    for (const client of sseClients) {
        if (client.writableEnded || client.destroyed) sseClients.delete(client)
    }
    if (sseClients.size >= MAX_SSE_CLIENTS) {
        return sendJson(res, 503, { error: '实时日志连接数已达上限，请关闭多余标签页。' })
    }

    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff'
    })
    res.flushHeaders?.()

    // 先将增量日志推送给已连接的旧客户端，再把当前新连接加入并补发最近历史，避免吞日志或重复推送
    guardTracker.sync({ emit: sseClients.size > 0 })
    sseClients.add(res)

    let cleaned = false
    let timer = null
    const onLog = entry => send('log', { ...entry, id: `pm:${entry.id}` }, `pm:${entry.id}`)
    const onStatus = () => send('status', getEffectiveStatusPayload('pm-status'))

    const cleanup = () => {
        if (cleaned) return
        cleaned = true
        if (timer) clearInterval(timer)
        sseClients.delete(res)
        pm.off('log', onLog)
        pm.off('status', onStatus)
        if (!res.writableEnded && !res.destroyed) {
            try {
                res.end()
            } catch {}
        }
    }

    const send = (event, data, id) => {
        if (cleaned || res.writableEnded || res.destroyed) return
        let frame = ''
        if (id != null) frame += `id: ${id}\n`
        frame += `event: ${event}\n`
        frame += `data: ${JSON.stringify(data)}\n\n`
        try {
            res.write(frame)
        } catch {
            cleanup()
        }
    }

    pm.on('log', onLog)
    pm.on('status', onStatus)

    timer = setInterval(() => {
        if (cleaned || res.writableEnded || res.destroyed) {
            cleanup()
            return
        }
        try {
            res.write(': ping\n\n')
        } catch {
            cleanup()
        }
    }, 15000)
    timer.unref?.()

    req.on('close', cleanup)
    req.on('error', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)

    send('hello', getEffectiveStatusPayload('hello'))

    const recentGuardLogs = guardTracker.logs.slice(-150)
    for (const entry of recentGuardLogs) {
        send('log', entry, entry.id)
    }
    for (const entry of pm.getLogs({ limit: 150 }).logs) {
        send('log', { ...entry, id: `pm:${entry.id}` }, `pm:${entry.id}`)
    }
}

const EMAIL_RE = /^[\w.+-]+@[\w-]+\.[\w.-]+$/
const LANG_CODE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks4:'])

function normalizeAccountProxyInput(body) {
    const rawProxyUrl = String(body.proxyUrl || '').trim()
    const rawProxyPort = body.proxyPort != null ? String(body.proxyPort).trim() : ''
    if (!rawProxyUrl) {
        return {
            proxyUrl: '',
            proxyPort: '0',
            proxyHttp: false,
            proxyUsername: '',
            proxyPassword: ''
        }
    }
    if (/[\r\n\0]/.test(rawProxyUrl) || /[\r\n\0]/.test(rawProxyPort)) {
        throw Object.assign(new Error('代理配置包含非法控制字符。'), { code: 'BAD_REQUEST' })
    }
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawProxyUrl)
    let parsedUrl
    try {
        parsedUrl = new URL(hasScheme ? rawProxyUrl : `http://${rawProxyUrl}`)
    } catch {
        throw Object.assign(new Error('代理地址格式无效，请检查协议、主机名与端口。'), { code: 'BAD_REQUEST' })
    }

    let protocol = parsedUrl.protocol.toLowerCase()
    if (protocol === 'socks5h:') protocol = 'socks5:'
    if (!ALLOWED_PROXY_PROTOCOLS.has(protocol)) {
        throw Object.assign(new Error('代理协议仅支持 http、https、socks5 或 socks4。'), { code: 'BAD_REQUEST' })
    }
    if (!parsedUrl.hostname) {
        throw Object.assign(new Error('代理地址缺少有效主机名。'), { code: 'BAD_REQUEST' })
    }

    let finalPort = null
    if (rawProxyPort && rawProxyPort !== '0') {
        if (!/^\d+$/.test(rawProxyPort)) {
            throw Object.assign(new Error('代理端口必须是 1~65535 的整数。'), { code: 'BAD_REQUEST' })
        }
        const n = Number(rawProxyPort)
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
            throw Object.assign(new Error('代理端口范围必须在 1~65535 之间。'), { code: 'BAD_REQUEST' })
        }
        finalPort = String(n)
    } else if (parsedUrl.port) {
        const n = Number(parsedUrl.port)
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
            throw Object.assign(new Error('代理地址中的内联端口无效（范围 1~65535）。'), { code: 'BAD_REQUEST' })
        }
        finalPort = String(n)
    }

    if (!finalPort) {
        throw Object.assign(new Error('启用独立代理时必须填写有效的代理端口（1~65535）。'), { code: 'BAD_REQUEST' })
    }

    const res = {
        proxyUrl: `${protocol}//${parsedUrl.hostname}`,
        proxyPort: finalPort,
        proxyHttp: Boolean(body.proxyHttp)
    }

    if (body.proxyUsername !== undefined) {
        res.proxyUsername = String(body.proxyUsername ?? '').trim()
    } else if (parsedUrl.username) {
        try {
            res.proxyUsername = decodeURIComponent(parsedUrl.username)
        } catch {
            res.proxyUsername = parsedUrl.username
        }
    }

    if (body.proxyPassword !== undefined) {
        res.proxyPassword = String(body.proxyPassword ?? '')
    } else if (parsedUrl.password) {
        try {
            res.proxyPassword = decodeURIComponent(parsedUrl.password)
        } catch {
            res.proxyPassword = parsedUrl.password
        }
    }

    const hasExplicitCreds =
        Boolean(res.proxyUsername && res.proxyUsername.length > 0) ||
        Boolean(res.proxyPassword && res.proxyPassword.length > 0)

    if (protocol === 'socks4:' || protocol === 'socks5:') {
        if (hasExplicitCreds) {
            throw Object.assign(
                new Error('Chromium/Patchright 内核暂不支持带账号密码的 SOCKS 代理，请改用 HTTP 代理或本地免密转发端口。'),
                { code: 'BAD_REQUEST' }
            )
        }
        // 从带账密 HTTP 代理切换为免密 SOCKS 代理时，自动清空残留凭据以防主引擎校验报错
        res.proxyUsername = ''
        res.proxyPassword = ''
    } else if (res.proxyUsername !== undefined || res.proxyPassword !== undefined) {
        const uSet = Boolean(res.proxyUsername && res.proxyUsername.length > 0)
        const pSet = Boolean(res.proxyPassword && res.proxyPassword.length > 0)
        if (uSet !== pSet) {
            throw Object.assign(new Error('代理用户名与密码必须同时填写或同时留空。'), { code: 'BAD_REQUEST' })
        }
    }

    return res
}

const server = http.createServer(async (req, res) => {
    let url
    try {
        url = new URL(req.url, `http://${HOST}:${PORT}`)
    } catch {
        return sendJson(res, 400, { error: '无效请求地址' })
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const method = req.method || 'GET'

    const guardCheck = validateLocalRequest(req, method, pathname)
    if (!guardCheck.ok) {
        return sendJson(res, guardCheck.status, {
            error: guardCheck.error,
            ...(guardCheck.code ? { code: guardCheck.code } : {})
        })
    }

    try {
        if (method === 'GET' && pathname === '/') {
            const html = fs.readFileSync(HTML_PATH, 'utf8')
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',
                'Referrer-Policy': 'no-referrer',
                'Content-Security-Policy': CSP_HEADER_VALUE,
                'Set-Cookie': `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}; HttpOnly; SameSite=Strict; Path=/`
            })
            return res.end(html)
        }

        if (method === 'GET' && pathname === '/api/health') {
            guardTracker.sync({ emit: sseClients.size > 0 })
            const eff = getEffectiveStatusPayload('health')
            return sendJson(res, 200, {
                ok: true,
                version: pkgVersion,
                state: eff.state,
                source: eff.source
            })
        }

        if (method === 'GET' && pathname === '/api/events') {
            return handleSse(req, res)
        }

        if (method === 'GET' && pathname === '/api/overview') {
            guardTracker.sync({ emit: sseClients.size > 0 })
            const rawAccounts = getActiveAccounts(PROJECT_ROOT)
            const sessions = getSessions()
            const guard = loadGuardConfig(PROJECT_ROOT)
            const completion = getCompletionState(PROJECT_ROOT, rawAccounts)
            const accounts = enrichAccounts(rawAccounts, sessions, completion, guard)
            const task = await queryScheduledTask()
            const cfgLoaded = loadConfigSafe(PROJECT_ROOT)
            return sendJson(res, 200, {
                version: pkgVersion,
                projectRoot: PROJECT_ROOT,
                status: getEffectiveStatusPayload('overview'),
                points: getEffectivePointsPayload(),
                login: { ...loginState },
                accounts,
                sessions,
                guard,
                completion,
                task,
                config: cfgLoaded?.data ? redactSecrets(cfgLoaded.data) : null
            })
        }

        if (method === 'GET' && pathname === '/api/ip-check') {
            const guard = loadGuardConfig(PROJECT_ROOT)
            const accounts = getActiveAccounts(PROJECT_ROOT)
            const rawEnv = readRawEnvMap(PROJECT_ROOT)
            const slotParam = url.searchParams.get('slot')
            const targetSlot = slotParam != null && slotParam !== '' ? Number(slotParam) : null

            if (targetSlot != null) {
                const acc = accounts.find(a => Number(a.slot) === targetSlot)
                if (!acc) return sendJson(res, 404, { error: `未找到账号槽位 #${targetSlot}` })
                const proxyUrl = buildProxyUrlFromAccount(acc, rawEnv)
                const expectedCountry = resolveAccountExpectedCountry(acc, guard)
                const ipInfo = await checkExitIp({ proxyUrl })
                return sendJson(res, 200, {
                    ...ipInfo,
                    slot: acc.slot,
                    email: acc.email,
                    expectedCountry,
                    enforceCountryCheck: guard.enforceCountryCheck,
                    matched: Boolean(ipInfo.ok && ipInfo.countryCode === expectedCountry)
                })
            }

            // 未指定 slot 时：按各账号代理去重检测并汇总
            const cache = new Map()
            const perAccount = []
            for (const acc of accounts) {
                const proxyUrl = buildProxyUrlFromAccount(acc, rawEnv)
                const cacheKey = proxyUrl || '__DIRECT__'
                if (!cache.has(cacheKey)) cache.set(cacheKey, await checkExitIp({ proxyUrl }))
                const info = cache.get(cacheKey)
                const expectedCountry = resolveAccountExpectedCountry(acc, guard)
                perAccount.push({
                    slot: acc.slot,
                    email: acc.email,
                    expectedCountry,
                    matched: Boolean(info.ok && info.countryCode === expectedCountry),
                    ...info
                })
            }

            const primary =
                perAccount[0] || {
                    ...(await checkExitIp({ proxyUrl: null })),
                    expectedCountry: guard.expectedCountry
                }
            const allMatched = perAccount.length
                ? perAccount.every(item => item.matched)
                : Boolean(primary.ok && primary.countryCode === guard.expectedCountry)

            return sendJson(res, 200, {
                ...primary,
                expectedCountry: primary.expectedCountry || guard.expectedCountry,
                enforceCountryCheck: guard.enforceCountryCheck,
                matched: allMatched,
                perAccount
            })
        }

        if (method === 'POST' && pathname === '/api/accounts/reorder') {
            const extLock = getExternalGuardLock()
            if (pm.getStatus().state !== 'idle' || loginState.running || startingRun || extLock) {
                return sendJson(res, 409, { error: '当前有任务或手动登录正在运行，请先停止后再调整槽位顺序。' })
            }
            const body = await readJsonBody(req)
            const result = await runEnvWrite(() => reorderAccountsInEnv(ENV_PATH, body.orderedSlots))
            if (result.changed) {
                pm.note(
                    'info',
                    `已调整账号槽位执行顺序：${result.accounts.map(a => `#${a.slot} ${a.email}`).join(' → ')}`
                )
            }
            return sendJson(res, 200, { ok: true, ...result })
        }

        if (method === 'POST' && pathname === '/api/accounts') {
            const body = await readJsonBody(req)
            const email = String(body.email || '').trim()
            if (!EMAIL_RE.test(email)) {
                return sendJson(res, 400, { error: '请输入有效的微软邮箱地址。' })
            }

            const rawGeo = String(body.geoLocale || 'CN').trim()
            const geoLocale = rawGeo.toUpperCase() === 'AUTO' ? 'auto' : rawGeo.toUpperCase()
            if (geoLocale !== 'auto' && !/^[A-Z]{2}$/.test(geoLocale)) {
                return sendJson(res, 400, { error: '账号地区代码必须是两位字母（如 CN、US）或 auto。' })
            }

            const langCode = String(body.langCode || 'zh-CN').trim()
            if (!LANG_CODE_RE.test(langCode)) {
                return sendJson(res, 400, { error: '账号语言代码格式无效（例如 zh-CN、en-US）。' })
            }

            const proxyFields = normalizeAccountProxyInput(body)

            const requestedSlot =
                body.slot != null && body.slot !== '' && Number.isInteger(Number(body.slot)) && Number(body.slot) >= 1
                    ? Number(body.slot)
                    : null

            const saved = await runEnvWrite(() => {
                if (!fs.existsSync(ENV_PATH)) {
                    const example = path.join(PROJECT_ROOT, 'env.example')
                    if (fs.existsSync(example)) fs.copyFileSync(example, ENV_PATH)
                    else fs.writeFileSync(ENV_PATH, '# Microsoft Rewards Accounts\n', 'utf8')
                }

                const existingAccounts = getActiveAccounts(PROJECT_ROOT)
                const dup = existingAccounts.find(
                    a => a.email.toLowerCase() === email.toLowerCase() && (requestedSlot == null || a.slot !== requestedSlot)
                )
                if (dup) {
                    throw Object.assign(new Error(`邮箱 ${email} 已存在于槽位 #${dup.slot}，请勿重复添加。`), {
                        code: 'CONFLICT'
                    })
                }

                return upsertAccount(ENV_PATH, requestedSlot, {
                    email,
                    geoLocale,
                    langCode,
                    ...proxyFields,
                    saveFingerprintMobile: body.saveFingerprintMobile !== false,
                    saveFingerprintDesktop: body.saveFingerprintDesktop !== false
                })
            })
            syncGlobalLastSuccess(PROJECT_ROOT)
            pm.note('info', `已${requestedSlot ? '更新' : '新增'}免密账号 #${saved.slot}: ${email}`)
            return sendJson(res, 200, { ok: true, ...saved, accounts: getActiveAccounts(PROJECT_ROOT) })
        }

        if (method === 'DELETE' && pathname.startsWith('/api/accounts/')) {
            const slot = Number(pathname.slice('/api/accounts/'.length))
            if (!Number.isInteger(slot) || slot < 1) return sendJson(res, 400, { error: '账号编号无效' })
            const deleteSession = url.searchParams.get('deleteSession') === '1'

            if (deleteSession) {
                const extLock = getExternalGuardLock()
                if (pm.getStatus().state !== 'idle' || loginState.running || startingRun || extLock) {
                    return sendJson(res, 409, { error: '当前有任务或手动登录正在运行，无法同时清除本地会话。' })
                }
            }

            const { targetAcc, resDel } = await runEnvWrite(() => {
                const acc = getActiveAccounts(PROJECT_ROOT).find(a => a.slot === slot)
                const del = deleteAccount(ENV_PATH, slot)
                return { targetAcc: acc, resDel: del }
            })
            let sessionRemoved = 0
            if (targetAcc?.email) {
                clearCompletedToday(PROJECT_ROOT, targetAcc.email)
                if (deleteSession) {
                    const loaded = loadConfigSafe(PROJECT_ROOT)
                    const sessionPath =
                        typeof loaded?.data?.sessionPath === 'string' ? loaded.data.sessionPath : 'sessions'
                    const sr = deleteStoredSessions(PROJECT_ROOT, sessionPath, targetAcc.email)
                    sessionRemoved = sr.removed ?? 0
                }
            }
            syncGlobalLastSuccess(PROJECT_ROOT)
            pm.note(
                'info',
                `已移除账号槽位 #${slot}${targetAcc ? ` (${targetAcc.email})` : ''}${deleteSession ? `，并清除本地会话 ${sessionRemoved} 条` : '（已保留本地会话）'}`
            )
            return sendJson(res, 200, {
                ok: true,
                ...resDel,
                sessionRemoved,
                accounts: getActiveAccounts(PROJECT_ROOT)
            })
        }

        if (method === 'POST' && pathname === '/api/manual-login') {
            const body = await readJsonBody(req)
            const email = String(body.email || '').trim()
            const platform = ['both', 'desktop', 'mobile'].includes(body.platform) ? body.platform : 'both'
            if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: '请输入有效的微软邮箱地址。' })
            const state = startManualLogin({ email, platform, fresh: Boolean(body.fresh) })
            return sendJson(res, 202, { ok: true, login: state })
        }

        if (method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
            const extLock = getExternalGuardLock()
            if (pm.getStatus().state !== 'idle' || loginState.running || startingRun || extLock) {
                return sendJson(res, 409, { error: '当前有任务或手动登录正在运行，请先停止后再清除会话。' })
            }
            let email
            try {
                email = decodeURIComponent(pathname.slice('/api/sessions/'.length)).trim()
            } catch {
                return sendJson(res, 400, { error: '邮箱参数编码无效。' })
            }
            if (!email) return sendJson(res, 400, { error: '缺少账号邮箱。' })
            const loaded = loadConfigSafe(PROJECT_ROOT)
            const sessionPath = typeof loaded?.data?.sessionPath === 'string' ? loaded.data.sessionPath : 'sessions'
            const result = deleteStoredSessions(PROJECT_ROOT, sessionPath, email)
            pm.note('info', `已清除 ${email} 的本地会话（${result.removed} 条）。`)
            return sendJson(res, 200, { ok: true, ...result, sessions: getSessions() })
        }

        if (method === 'PATCH' && pathname === '/api/config') {
            const body = await readJsonBody(req)
            const outcome = await runConfigWrite(async () => {
                const cleanPatch = stripRedactedSecrets(body)
                const current = readConfig(PROJECT_ROOT).data
                const merged = deepMerge(current, cleanPatch)
                const validated = await validateConfig(merged, { projectRoot: PROJECT_ROOT })
                if (!validated.ok) {
                    return { ok: false, errors: validated.errors }
                }
                const finalCfg = validated.value ?? merged
                writeConfigAtomic(PROJECT_ROOT, finalCfg)
                return { ok: true, config: finalCfg }
            })
            if (!outcome.ok) {
                return sendJson(res, 422, { error: '配置校验未通过', details: outcome.errors })
            }
            pm.note('info', '已更新并保存 config.json（下次启动任务生效）。')
            return sendJson(res, 200, { ok: true, config: redactSecrets(outcome.config) })
        }

        if (method === 'PUT' && pathname === '/api/guard') {
            const body = await readJsonBody(req)
            const allowedGuardKeys = [
                'enabled',
                'expectedCountry',
                'enforceCountryCheck',
                'allowBypassWhenIpCheckOffline',
                'skipIfCompletedToday',
                'requireSavedSessionWhenPasswordless',
                'bootDelayMinutes',
                'notifyOnFinish',
                'notifyOnGuardBlock'
            ]
            const safePatch = {}
            for (const k of allowedGuardKeys) {
                if (body[k] !== undefined) safePatch[k] = body[k]
            }
            if (safePatch.expectedCountry !== undefined) {
                const c = String(safePatch.expectedCountry || '').trim().toUpperCase()
                if (!/^[A-Z]{2}$/.test(c)) {
                    return sendJson(res, 400, { error: '期望出口国家码必须是两位大写字母，例如 CN 或 US。' })
                }
            }
            if (safePatch.bootDelayMinutes !== undefined) {
                const d = Number(safePatch.bootDelayMinutes)
                if (!Number.isFinite(d) || d < 0 || d > 60) {
                    return sendJson(res, 400, { error: '开机延迟分钟数必须是 0~60 之间的数字。' })
                }
            }
            const { saved, taskSynced, taskSyncError } = await runGuardWrite(async () => {
                const prevGuard = loadGuardConfig(PROJECT_ROOT)
                const nextSaved = saveGuardConfig(safePatch, PROJECT_ROOT)
                let synced = false
                let syncErr = null
                if (nextSaved.bootDelayMinutes !== prevGuard.bootDelayMinutes) {
                    const task = await queryScheduledTask()
                    if (task?.installed) {
                        try {
                            await runPowerShellScript('install-task.ps1', [
                                '-DelayMinutes',
                                String(nextSaved.bootDelayMinutes)
                            ])
                            synced = true
                            pm.note(
                                'info',
                                `[定时任务] 检测到延迟变更为 ${nextSaved.bootDelayMinutes} 分钟，已自动同步更新 Windows 开机任务。`
                            )
                        } catch (errSync) {
                            syncErr = errSync instanceof Error ? errSync.message : String(errSync)
                            pm.note('warn', `[定时任务] 自动同步延迟失败（护栏配置已保存）：${syncErr}`)
                        }
                    }
                }
                return { saved: nextSaved, taskSynced: synced, taskSyncError: syncErr }
            })
            pm.note(
                'info',
                `已保存防误触护栏配置（默认国家=${saved.expectedCountry}，开机延迟=${saved.bootDelayMinutes}分钟）。`
            )
            return sendJson(res, 200, { ok: true, guard: saved, taskSynced, ...(taskSyncError ? { taskSyncError } : {}) })
        }

        if (method === 'POST' && pathname === '/api/guard/reset-today') {
            const body = await readJsonBody(req)
            const targetEmail = body.email ? String(body.email).trim() : null
            clearCompletedToday(PROJECT_ROOT, targetEmail)
            syncGlobalLastSuccess(PROJECT_ROOT)
            pm.note(
                'info',
                targetEmail
                    ? `已重置单号 ${targetEmail} 的今日完成标记。`
                    : '已清空全部账号的今日完成标记。'
            )
            return sendJson(res, 200, { ok: true, completion: getCompletionState(PROJECT_ROOT) })
        }

        if (method === 'POST' && pathname === '/api/start') {
            if (startingRun) {
                return sendJson(res, 409, { error: '正在执行启动前校验，请勿重复提交。', code: 'ALREADY_STARTING' })
            }
            if (loginState.running) {
                return sendJson(res, 409, { error: '当前正在手动登录，请先完成登录再启动任务。', code: 'LOGIN_ACTIVE' })
            }
            const extLock = getExternalGuardLock()
            if (extLock) {
                const holderPid = extLock.childPid || extLock.pid
                const msg = `检测到开机定时任务正在后台运行（PID ${holderPid}），已自动阻止重复启动！`
                pm.note('warn', `[防重复启动] ${msg}`)
                return sendJson(res, 409, { error: msg, code: 'EXTERNAL_GUARD_RUNNING', externalGuard: extLock })
            }
            if (pm.getStatus().state !== 'idle') {
                return sendJson(res, 409, { error: '任务已在运行中，请勿重复启动。', code: 'ALREADY_RUNNING' })
            }

            startingRun = true
            try {
                const body = await readJsonBody(req)
                let targetSlot = null
                if (body.slot != null && body.slot !== '') {
                    const n = Number(body.slot)
                    if (!Number.isInteger(n) || n < 1) {
                        return sendJson(res, 400, { error: '账号槽位编号必须是正整数。' })
                    }
                    targetSlot = n
                }
                const bypassGuard = Boolean(body.bypassGuard)

                let accountsToRun = []
                let skippedNotice = null

                if (!bypassGuard) {
                    const check = await evaluateGuard({
                        projectRoot: PROJECT_ROOT,
                        force: Boolean(body.ignoreToday),
                        targetSlot
                    })
                    if (!check.allowed) {
                        pm.note('warn', `[护栏拦截] ${check.blockReason}`)
                        return sendJson(res, 409, {
                            error: check.blockReason,
                            code: check.blockCode,
                            guardCheck: check
                        })
                    }
                    accountsToRun = check.passedAccounts
                    if (check.partial) {
                        skippedNotice = `已跳过 ${check.blockedAccounts.length} 个异常账号（${check.blockedAccounts.map(b => `${b.email}:${b.blockCode}`).join('、')}），继续运行其余 ${accountsToRun.length} 个账号。`
                        pm.note('warn', `[部分放行] ${skippedNotice}`)
                    } else {
                        pm.note(
                            'info',
                            `[护栏通过] 放行 ${accountsToRun.length} 个账号：${accountsToRun.map(a => `#${a.slot} ${a.email}`).join('、')}`
                        )
                    }
                } else {
                    const all = getActiveAccounts(PROJECT_ROOT)
                    accountsToRun = targetSlot != null ? all.filter(a => a.slot === targetSlot) : all
                    if (!accountsToRun.length) {
                        return sendJson(res, 400, { error: '未找到可运行的账号配置。' })
                    }
                    pm.note('warn', `[强制启动] 已跳过护栏校验直接启动 ${accountsToRun.length} 个账号。`)
                }

                const lockRes = acquireRunLock({
                    projectRoot: PROJECT_ROOT,
                    source: 'console',
                    pid: process.pid,
                    logFile: null
                })
                if (!lockRes.acquired) {
                    const holderPid = lockRes.existing?.childPid || lockRes.existing?.pid || '未知'
                    const msg = `检测到后台已有任务正在运行（PID ${holderPid}），已阻止重复启动！`
                    pm.note('warn', `[防重复启动] ${msg}`)
                    return sendJson(res, 409, { error: msg, code: 'LOCK_BUSY', externalGuard: lockRes.existing })
                }

                try {
                    // 防止单号补跑/部分放行时被 dist/index.js 的全局 last-success.txt 误跳过
                    clearGlobalLastSuccessIfToday(PROJECT_ROOT)
                    const envOverrides = buildRunEnvForSlots(
                        PROJECT_ROOT,
                        accountsToRun.map(a => a.slot)
                    )
                    currentConsoleRunAccounts = accountsToRun.map(a => ({ slot: a.slot, email: a.email }))
                    currentConsoleRunDateKey = todayKey()
                    const info = pm.start({ env: envOverrides })
                    if (info.pid) {
                        updateRunLock({ childPid: info.pid }, { projectRoot: PROJECT_ROOT, expectedPid: process.pid })
                    }
                    return sendJson(res, 202, {
                        ok: true,
                        accountsToRun: currentConsoleRunAccounts,
                        skippedNotice,
                        ...info
                    })
                } catch (err) {
                    currentConsoleRunAccounts = []
                    currentConsoleRunDateKey = null
                    releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'console' })
                    throw err
                }
            } finally {
                startingRun = false
            }
        }

        if (method === 'POST' && pathname === '/api/stop') {
            if (pm.getStatus().state !== 'idle') {
                const stopping = pm.stop({ force: true })
                stopping.catch(() => {})
                return sendJson(res, 202, { ok: true, stopping: true, source: 'console' })
            }
            const extLock = getExternalGuardLock()
            if (extLock && (extLock.source === 'guard' || (extLock.source === 'console' && extLock.pid !== process.pid))) {
                const resStop = await stopExternalGuard(PROJECT_ROOT, { allowOrphanConsole: true })
                const label = extLock.source === 'guard' ? '后台开机定时任务' : '残留控制台运行任务'
                pm.note(
                    'warn',
                    `[控制台] 已强制停止${label}（PID ${resStop.pid}${resStop.childPid ? ` / 子进程 ${resStop.childPid}` : ''}）。`
                )
                guardTracker.sync({ emit: true })
                broadcastSse('status', getEffectiveStatusPayload('external-guard-stopped'))
                return sendJson(res, 200, { ok: true, stopping: true, source: extLock.source, ...resStop })
            }
            return sendJson(res, 409, { error: '当前没有正在运行的任务。', code: 'NOT_RUNNING' })
        }

        if (method === 'POST' && pathname === '/api/task-install') {
            const guard = loadGuardConfig(PROJECT_ROOT)
            const out = await runPowerShellScript('install-task.ps1', [
                '-DelayMinutes',
                String(guard.bootDelayMinutes ?? 3)
            ])
            const task = await queryScheduledTask()
            pm.note('info', `[定时任务] 已注册 Windows 开机登录任务：${out || TASK_NAME}`)
            return sendJson(res, 200, { ok: true, output: out, task })
        }

        if (method === 'POST' && pathname === '/api/task-uninstall') {
            const out = await runPowerShellScript('uninstall-task.ps1')
            const task = await queryScheduledTask()
            pm.note('info', `[定时任务] 已卸载 Windows 开机任务：${out || TASK_NAME}`)
            return sendJson(res, 200, { ok: true, output: out, task })
        }

        if (method === 'POST' && pathname === '/api/shutdown') {
            sendJson(res, 202, { ok: true })
            setTimeout(async () => {
                for (const client of [...sseClients]) {
                    sseClients.delete(client)
                    try {
                        if (!client.writableEnded && !client.destroyed) client.end()
                    } catch {}
                    try {
                        client.destroy?.()
                    } catch {}
                }
                if (pm.getStatus().state !== 'idle') {
                    await Promise.race([
                        pm.stop({ force: true }).catch(() => {}),
                        new Promise(r => setTimeout(r, 800))
                    ])
                }
                if (loginChild && !loginChild.killed) {
                    if (loginChild.pid) {
                        await Promise.race([
                            stopProcessTree(loginChild.pid).catch(() => {}),
                            new Promise(r => setTimeout(r, 800))
                        ])
                    }
                    try {
                        if (!loginChild.killed) loginChild.kill()
                    } catch {}
                }
                releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'console' })
                const forceTimer = setTimeout(() => process.exit(0), 1200)
                forceTimer.unref?.()
                server.close(() => process.exit(0))
                server.closeAllConnections?.()
            }, 40)
            return
        }

        return sendJson(res, 404, { error: '接口不存在' })
    } catch (err) {
        const status =
            err?.code === 'BAD_REQUEST'
                ? 400
                : err?.code === 'PAYLOAD_TOO_LARGE'
                  ? 413
                  : err?.code === 'CONFLICT' || err?.code === 'ALREADY_RUNNING' || err?.code === 'NOT_RUNNING'
                    ? 409
                    : 500
        return sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    }
})

let shuttingDown = false
async function gracefulExit(exitCode = 0) {
    if (shuttingDown) return
    shuttingDown = true
    for (const client of [...sseClients]) {
        sseClients.delete(client)
        try {
            if (!client.writableEnded && !client.destroyed) client.end()
        } catch {}
        try {
            client.destroy?.()
        } catch {}
    }
    if (pm.getStatus().state !== 'idle') {
        await Promise.race([
            pm.stop({ force: true }).catch(() => {}),
            new Promise(r => setTimeout(r, 800))
        ])
    }
    if (loginChild && !loginChild.killed) {
        if (loginChild.pid) {
            await Promise.race([
                stopProcessTree(loginChild.pid).catch(() => {}),
                new Promise(r => setTimeout(r, 800))
            ])
        }
        try {
            if (!loginChild.killed) loginChild.kill()
        } catch {}
    }
    releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'console' })
    const forceTimer = setTimeout(() => process.exit(exitCode), 1200)
    forceTimer.unref?.()
    server.close(() => process.exit(exitCode))
    server.closeAllConnections?.()
}

process.once('SIGINT', () => {
    void gracefulExit(0)
})
process.once('SIGTERM', () => {
    void gracefulExit(0)
})

function probeExistingConsole(port) {
    return new Promise(resolve => {
        const req = http.get(
            {
                host: HOST,
                port,
                path: '/api/health',
                timeout: 1500
            },
            res => {
                let body = ''
                res.setEncoding('utf8')
                res.on('data', chunk => {
                    body += chunk
                })
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(body)
                        resolve(res.statusCode === 200 && parsed?.ok === true && typeof parsed?.version === 'string')
                    } catch {
                        resolve(false)
                    }
                })
            }
        )
        req.on('error', () => resolve(false))
        req.on('timeout', () => {
            req.destroy()
            resolve(false)
        })
    })
}

server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
        void probeExistingConsole(PORT).then(isConsole => {
            if (isConsole) {
                console.log(`[webui] 端口 ${PORT} 已在运行本控制台，直接复用现有实例。`)
                process.exit(0)
            } else {
                console.error(`[webui] 端口 ${PORT} 已被其他程序占用（非本控制台服务），请改用 --port 指定端口或释放占用。`)
                process.exit(1)
            }
        })
        return
    }
    console.error('[webui] 启动失败:', err)
    process.exit(1)
})

server.listen(PORT, HOST, () => {
    console.log(`[webui] Microsoft Rewards 中文桌面控制台已启动: http://${HOST}:${PORT}`)
})
