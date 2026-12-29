import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function resolveSystemBin(binName) {
    if (process.platform !== 'win32') return binName
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
    const map = {
        'curl.exe': path.join(sysRoot, 'System32', 'curl.exe'),
        'taskkill.exe': path.join(sysRoot, 'System32', 'taskkill.exe'),
        taskkill: path.join(sysRoot, 'System32', 'taskkill.exe'),
        'tasklist.exe': path.join(sysRoot, 'System32', 'tasklist.exe'),
        tasklist: path.join(sysRoot, 'System32', 'tasklist.exe'),
        'powershell.exe': path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    }
    const target = map[binName] || path.join(sysRoot, 'System32', binName)
    return fs.existsSync(target) ? target : binName
}

function writeFileAtomicSync(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
        fs.writeFileSync(tmp, content, 'utf8')
        try {
            fs.renameSync(tmp, filePath)
        } catch (err) {
            if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
                fs.copyFileSync(tmp, filePath)
                try {
                    fs.unlinkSync(tmp)
                } catch {}
            } else {
                throw err
            }
        }
    } catch (err) {
        try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
        } catch {}
        throw err
    }
}

import { listAccounts } from '../api/envEditor.js'
import { listStoredSessions } from '../api/sessionStore.js'
import { getProjectRoot, loadConfigSafe } from '../api/lib.js'
import { parseLogLine, createRunState, applyLogToRunState } from '../api/logParser.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = getProjectRoot(__dirname)

export const DEFAULT_GUARD_CONFIG = {
    enabled: true,
    expectedCountry: 'CN',
    enforceCountryCheck: true,
    allowBypassWhenIpCheckOffline: false,
    skipIfCompletedToday: true,
    requireSavedSessionWhenPasswordless: true,
    bootDelayMinutes: 3,
    notifyOnFinish: true,
    notifyOnGuardBlock: true
}

export function todayKey() {
    const now = new Date()
    const y = now.getFullYear()
    const m = String(now.getMonth() + 1).padStart(2, '0')
    const d = String(now.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
}

export function ensureLocalConfigFiles(projectRoot = PROJECT_ROOT) {
    const pairs = [
        ['config.json', 'config.example.json'],
        ['guard-config.json', 'guard-config.example.json']
    ]
    for (const [target, example] of pairs) {
        const dst = path.join(projectRoot, target)
        const src = path.join(projectRoot, example)
        if (!fs.existsSync(dst) && fs.existsSync(src)) {
            try {
                fs.copyFileSync(src, dst)
            } catch {}
        }
    }
}

export function pruneOldLogs(projectRoot = PROJECT_ROOT, retainDays = 14) {
    const logsDir = path.join(projectRoot, 'logs')
    if (!fs.existsSync(logsDir)) return 0
    const cutoff = Date.now() - Math.max(1, retainDays) * 24 * 60 * 60 * 1000
    let removed = 0
    try {
        for (const entry of fs.readdirSync(logsDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.log')) continue
            const fullPath = path.join(logsDir, entry.name)
            try {
                const stat = fs.statSync(fullPath)
                if (stat.mtimeMs < cutoff) {
                    fs.unlinkSync(fullPath)
                    removed++
                }
            } catch {}
        }
    } catch {}
    return removed
}

function pruneUnknownLoginCaptures(dirPath, cutoff) {
    let removed = 0
    let entries
    try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
        return 0
    }

    const subdirs = entries.filter(entry => entry.isDirectory())
    const hasCaptureFiles = entries.some(
        entry => entry.isFile() && (entry.name === 'metadata.json' || entry.name === 'page.html' || entry.name === 'screenshot.png')
    )

    if (hasCaptureFiles && subdirs.length === 0) {
        try {
            const stat = fs.statSync(dirPath)
            if (stat.mtimeMs < cutoff) {
                fs.rmSync(dirPath, { recursive: true, force: true })
                return 1
            }
        } catch {}
        return 0
    }

    for (const sub of subdirs) {
        const subPath = path.join(dirPath, sub.name)
        removed += pruneUnknownLoginCaptures(subPath, cutoff)
        try {
            if (fs.existsSync(subPath) && fs.readdirSync(subPath).length === 0) {
                fs.rmdirSync(subPath)
            }
        } catch {}
    }

    return removed
}

export function pruneOldDiagnostics(projectRoot = PROJECT_ROOT, retainDays = 14, maxErrorDirs = 20) {
    const diagDir = path.join(projectRoot, 'diagnostics')
    if (!fs.existsSync(diagDir)) return 0
    const cutoff = Date.now() - Math.max(1, retainDays) * 24 * 60 * 60 * 1000
    const limit = Number.isInteger(maxErrorDirs) && maxErrorDirs >= 0 ? maxErrorDirs : 20
    let removed = 0
    const keptErrorDirs = []

    try {
        for (const entry of fs.readdirSync(diagDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue
            const fullPath = path.join(diagDir, entry.name)
            if (entry.name.startsWith('error-')) {
                try {
                    const stat = fs.statSync(fullPath)
                    if (stat.mtimeMs < cutoff) {
                        fs.rmSync(fullPath, { recursive: true, force: true })
                        removed++
                    } else {
                        keptErrorDirs.push({ fullPath, mtimeMs: stat.mtimeMs })
                    }
                } catch {}
            } else if (entry.name === 'unknown-login-pages') {
                removed += pruneUnknownLoginCaptures(fullPath, cutoff)
            }
        }
    } catch {}

    if (keptErrorDirs.length > limit) {
        keptErrorDirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
        for (const item of keptErrorDirs.slice(limit)) {
            try {
                fs.rmSync(item.fullPath, { recursive: true, force: true })
                removed++
            } catch {}
        }
    }

    return removed
}

export function loadGuardConfig(projectRoot = PROJECT_ROOT) {
    const filePath = path.join(projectRoot, 'guard-config.json')
    if (!fs.existsSync(filePath)) return { ...DEFAULT_GUARD_CONFIG }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        return {
            ...DEFAULT_GUARD_CONFIG,
            ...(parsed && typeof parsed === 'object' ? parsed : {}),
            expectedCountry: String(parsed?.expectedCountry || DEFAULT_GUARD_CONFIG.expectedCountry)
                .trim()
                .toUpperCase()
        }
    } catch {
        return { ...DEFAULT_GUARD_CONFIG }
    }
}

export function saveGuardConfig(patch, projectRoot = PROJECT_ROOT) {
    const current = loadGuardConfig(projectRoot)
    const next = { ...current, ...patch }
    next.expectedCountry = String(next.expectedCountry || 'CN')
        .trim()
        .toUpperCase()
    if (!/^[A-Z]{2}$/.test(next.expectedCountry)) {
        throw new Error('期望出口国家码必须是两位大写字母，例如 CN 或 US。')
    }
    const delay = Number(next.bootDelayMinutes)
    next.bootDelayMinutes = Number.isFinite(delay) ? Math.max(0, Math.min(60, Math.round(delay))) : 3
    for (const key of [
        'enabled',
        'enforceCountryCheck',
        'allowBypassWhenIpCheckOffline',
        'skipIfCompletedToday',
        'requireSavedSessionWhenPasswordless',
        'notifyOnFinish',
        'notifyOnGuardBlock'
    ]) {
        next[key] = Boolean(next[key])
    }

    const filePath = path.join(projectRoot, 'guard-config.json')
    writeFileAtomicSync(filePath, JSON.stringify(next, null, 2) + '\n')
    return next
}

// ---- 按账号粒度的当日防重跑状态（logs/daily-status.json + 兼容 logs/last-success.txt） ----

function getDailyStatusPath(projectRoot = PROJECT_ROOT) {
    return path.join(projectRoot, 'logs', 'daily-status.json')
}

function getLastSuccessPath(projectRoot = PROJECT_ROOT) {
    return path.join(projectRoot, 'logs', 'last-success.txt')
}

export function readDailyStatus(projectRoot = PROJECT_ROOT, targetDateKey = todayKey()) {
    const filePath = getDailyStatusPath(projectRoot)
    if (fs.existsSync(filePath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
            if (parsed?.date === targetDateKey && parsed?.completed && typeof parsed.completed === 'object') {
                return { date: targetDateKey, completed: parsed.completed }
            }
        } catch {}
    }
    return { date: targetDateKey, completed: {} }
}

function writeDailyStatus(projectRoot, data) {
    const filePath = getDailyStatusPath(projectRoot)
    try {
        writeFileAtomicSync(filePath, JSON.stringify(data, null, 2) + '\n')
    } catch {}
}

export function clearGlobalLastSuccessIfToday(projectRoot = PROJECT_ROOT, targetDateKey = todayKey()) {
    const filePath = getLastSuccessPath(projectRoot)
    try {
        if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').trim() === targetDateKey) {
            fs.unlinkSync(filePath)
        }
    } catch {}
}

export function syncGlobalLastSuccess(projectRoot = PROJECT_ROOT, accounts = null, targetDateKey = todayKey()) {
    const list = accounts ?? getActiveAccounts(projectRoot)
    const daily = readDailyStatus(projectRoot, targetDateKey)
    const allDone =
        list.length > 0 &&
        list.every(acc => Boolean(daily.completed[String(acc.email || '').trim().toLowerCase()]))

    const stateFile = getLastSuccessPath(projectRoot)
    if (allDone) {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true })
        fs.writeFileSync(stateFile, targetDateKey, 'utf8')
    } else {
        clearGlobalLastSuccessIfToday(projectRoot, targetDateKey)
    }
    return allDone
}

export function markAccountCompletedToday(projectRoot = PROJECT_ROOT, email, meta = {}) {
    const key = String(email || '').trim().toLowerCase()
    if (!key) return null
    const targetDateKey = meta.dateKey || todayKey()
    // 若跨午夜结束（任务启动于昨日，当前已是次日），不覆写或误标次日的完成记录
    if (targetDateKey !== todayKey()) {
        return readDailyStatus(projectRoot, todayKey())
    }
    const daily = readDailyStatus(projectRoot, targetDateKey)
    daily.completed[key] = {
        email: String(email).trim(),
        at: new Date().toISOString(),
        collected: meta.collected ?? null,
        balance: meta.balance ?? null
    }
    writeDailyStatus(projectRoot, daily)
    return daily
}

export function getCompletionState(projectRoot = PROJECT_ROOT, accounts = null) {
    const today = todayKey()
    const list = accounts ?? getActiveAccounts(projectRoot)
    const daily = readDailyStatus(projectRoot)
    let lastSuccessDate = null
    try {
        const val = fs.readFileSync(getLastSuccessPath(projectRoot), 'utf8').trim()
        if (val) lastSuccessDate = val
    } catch {}

    // 兼容旧单账号模式：若尚无 daily-status.json 但旧 last-success.txt === today 且只有 1 个号
    const completedMap = { ...daily.completed }
    if (Object.keys(completedMap).length === 0 && lastSuccessDate === today && list.length === 1) {
        const onlyKey = list[0].email.trim().toLowerCase()
        completedMap[onlyKey] = { email: list[0].email, at: null, collected: null, balance: null }
    }

    const completedEmails = list
        .filter(a => Boolean(completedMap[a.email.trim().toLowerCase()]))
        .map(a => a.email)
    const completedCount = completedEmails.length
    const totalAccounts = list.length
    const completedToday =
        totalAccounts > 0 ? completedCount >= totalAccounts : lastSuccessDate === today

    return {
        today,
        lastSuccessDate,
        totalAccounts,
        completedCount,
        completedEmails,
        completedMap,
        completedToday
    }
}

export function markCompletedToday(projectRoot = PROJECT_ROOT) {
    const accounts = getActiveAccounts(projectRoot)
    for (const acc of accounts) {
        markAccountCompletedToday(projectRoot, acc.email)
    }
    syncGlobalLastSuccess(projectRoot, accounts)
}

export function clearCompletedToday(projectRoot = PROJECT_ROOT, email = null) {
    if (!email) {
        const dPath = getDailyStatusPath(projectRoot)
        const sPath = getLastSuccessPath(projectRoot)
        if (fs.existsSync(dPath)) fs.unlinkSync(dPath)
        if (fs.existsSync(sPath)) fs.unlinkSync(sPath)
        return
    }
    const key = String(email).trim().toLowerCase()
    const daily = readDailyStatus(projectRoot)
    if (key in daily.completed) {
        delete daily.completed[key]
        writeDailyStatus(projectRoot, daily)
    }
    clearGlobalLastSuccessIfToday(projectRoot)
}

// ---- 账号解析、代理构造与精确子进程环境重映射 ----

export function getActiveAccounts(projectRoot = PROJECT_ROOT) {
    const envPath = path.join(projectRoot, '.env')
    const list = listAccounts(envPath)
    return list.filter(a => a.email && !/@(example|test)\.(com|org)$/i.test(a.email))
}

export function readRawEnvMap(projectRoot = PROJECT_ROOT) {
    const envPath = path.join(projectRoot, '.env')
    const map = {}
    if (!fs.existsSync(envPath)) return map
    const raw = fs.readFileSync(envPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq === -1) continue
        const key = trimmed.slice(0, eq).trim()
        let val = trimmed.slice(eq + 1).trim()
        if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
            val = val
                .slice(1, -1)
                .replace(/\\(["\\ntr])/g, (_, ch) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch))
        } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
            val = val.slice(1, -1)
        }
        map[key] = val
    }
    return map
}

export function buildRunEnvForSlots(projectRoot = PROJECT_ROOT, slotsToRun = []) {
    const rawEnv = readRawEnvMap(projectRoot)
    const envOverrides = {}

    // 清空父进程和 .env 中所有已知 ACCOUNT_N_* 键，避免被 Load.ts 误读
    for (const key of Object.keys(process.env)) {
        if (/^ACCOUNT_\d+_/.test(key)) envOverrides[key] = ''
    }
    for (const key of Object.keys(rawEnv)) {
        if (/^ACCOUNT_\d+_/.test(key)) envOverrides[key] = ''
    }

    const totalActive = getActiveAccounts(projectRoot).length
    const uniqueSlots = [...new Set(slotsToRun.map(Number).filter(n => Number.isInteger(n) && n >= 1))]
    envOverrides.MRS_SUBSET_RUN = uniqueSlots.length < totalActive ? '1' : '0'
    uniqueSlots.forEach((slot, idx) => {
        const srcPrefix = `ACCOUNT_${slot}_`
        const dstPrefix = `ACCOUNT_${idx + 1}_`
        for (const [key, val] of Object.entries(rawEnv)) {
            if (key.startsWith(srcPrefix)) {
                envOverrides[`${dstPrefix}${key.slice(srcPrefix.length)}`] = val
            }
        }
    })

    return envOverrides
}

export function resolveAccountExpectedCountry(account, guardConfig) {
    const geo = String(account?.geoLocale || '').trim().toUpperCase()
    if (/^[A-Z]{2}$/.test(geo)) return geo
    return String(guardConfig?.expectedCountry || 'CN').trim().toUpperCase()
}

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks4:'])

export function buildProxyUrlFromAccount(account, rawEnv = null) {
    if (!account?.proxyUrl) return null
    const raw = String(account.proxyUrl).trim()
    if (!raw) return null
    const port = Number(account.proxyPort)
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    const base = (hasScheme ? raw : `http://${raw}`).replace(/^socks5h:\/\//i, 'socks5://')
    try {
        const u = new URL(base)
        if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol)) return null
        if (Number.isInteger(port) && port >= 1 && port <= 65535 && !u.port) {
            u.port = String(port)
        }
        // 如配置了代理用户名/密码，探测出口 IP 时按需携带（支持 HTTP/HTTPS/SOCKS，绝不写入日志）
        if (rawEnv && account.slot && !u.username && ALLOWED_PROXY_PROTOCOLS.has(u.protocol)) {
            const user = rawEnv[`ACCOUNT_${account.slot}_PROXY_USERNAME`]
            const pass = rawEnv[`ACCOUNT_${account.slot}_PROXY_PASSWORD`]
            if (user && pass) {
                u.username = user
                u.password = pass
            }
        }
        return u.toString().replace(/\/$/, '')
    } catch {
        return null
    }
}

export function sanitizeProxyForDisplay(proxyUrl) {
    if (!proxyUrl) return null
    try {
        const u = new URL(proxyUrl)
        u.username = ''
        u.password = ''
        return u.toString().replace(/\/$/, '')
    } catch {
        return proxyUrl
    }
}

function sanitizeErrorMessage(err, proxyUrl) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!proxyUrl) return msg
    const safe = sanitizeProxyForDisplay(proxyUrl) || '[REDACTED_PROXY]'
    return msg.split(proxyUrl).join(safe)
}

function safeDecodeURIComponent(val) {
    try {
        return decodeURIComponent(val)
    } catch {
        return val
    }
}

function escapeCurlConfigValue(val) {
    const str = String(val ?? '')
    if (/[\r\n\0]/.test(str)) {
        throw new Error('代理参数包含非法控制字符')
    }
    return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildCurlProxyConfigText(proxyUrl) {
    const normalized = String(proxyUrl).trim().replace(/^socks5h:\/\//i, 'socks5://')
    const u = new URL(normalized)
    if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol) || !u.hostname) {
        throw new Error('不支持的代理协议或主机名')
    }
    const hostPort = u.port ? `${u.hostname}:${u.port}` : u.hostname
    const lines = [`proxy = "${escapeCurlConfigValue(`${u.protocol}//${hostPort}`)}"`]
    if (u.username || u.password) {
        const user = safeDecodeURIComponent(u.username)
        const pass = safeDecodeURIComponent(u.password)
        lines.push(`proxy-user = "${escapeCurlConfigValue(`${user}:${pass}`)}"`)
    }
    return lines.join('\n') + '\n'
}

function fetchViaCurl(url, proxyUrl, timeoutSec = 6) {
    return new Promise((resolve, reject) => {
        let parsedTarget
        try {
            parsedTarget = new URL(url)
        } catch {
            return reject(new Error('无效的目标 URL'))
        }
        if (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') {
            return reject(new Error('不支持的目标协议'))
        }

        let curlConfig = ''
        if (proxyUrl) {
            try {
                curlConfig = buildCurlProxyConfigText(proxyUrl)
            } catch (err) {
                return reject(new Error(sanitizeErrorMessage(err, proxyUrl)))
            }
        }

        const curlBin = resolveSystemBin('curl.exe')
        const args = ['-fsSL', '--max-time', String(timeoutSec), '-A', 'MRS-Guard/1.0']
        if (curlConfig) args.push('-K', '-')
        args.push('--', url)

        const child = spawn(curlBin, args, {
            stdio: [curlConfig ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            windowsHide: true
        })

        let settled = false
        let stdout = ''
        let stderr = ''
        const maxBytes = 512 * 1024

        const finish = (err, out) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (err) return reject(new Error(sanitizeErrorMessage(err, proxyUrl)))
            resolve(out)
        }

        const timer = setTimeout(() => {
            try {
                child.kill()
            } catch {}
            finish(new Error(`curl timeout after ${timeoutSec + 2}s`))
        }, (timeoutSec + 2) * 1000)

        child.stdout?.on('data', chunk => {
            if (stdout.length < maxBytes) {
                stdout += chunk.toString('utf8')
            }
        })
        child.stderr?.on('data', chunk => {
            if (stderr.length < 4096) {
                stderr += chunk.toString('utf8')
            }
        })
        child.once('error', err => finish(err))
        child.once('close', code => {
            if (code === 0) {
                finish(null, stdout)
            } else {
                const detail = stderr.trim() || `curl exited with code ${code}`
                finish(new Error(detail))
            }
        })

        if (curlConfig && child.stdin) {
            child.stdin.on('error', () => {})
            child.stdin.end(curlConfig, 'utf8')
        }
    })
}

async function fetchJsonText(url, proxyUrl, timeoutMs = 6000) {
    if (proxyUrl) {
        return fetchViaCurl(url, proxyUrl, Math.ceil(timeoutMs / 1000))
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const resp = await fetch(url, {
            signal: controller.signal,
            headers: { Accept: 'application/json', 'User-Agent': 'MRS-Guard/1.0' }
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        return await resp.text()
    } finally {
        clearTimeout(timer)
    }
}

const IPIP_COUNTRY_MAP = {
    中国: 'CN',
    香港: 'HK',
    台湾: 'TW',
    澳门: 'MO',
    美国: 'US',
    日本: 'JP',
    新加坡: 'SG',
    英国: 'GB',
    韩国: 'KR',
    德国: 'DE',
    法国: 'FR',
    加拿大: 'CA',
    澳大利亚: 'AU',
    荷兰: 'NL',
    印度: 'IN',
    俄罗斯: 'RU',
    巴西: 'BR',
    马来西亚: 'MY',
    泰国: 'TH',
    越南: 'VN',
    菲律宾: 'PH',
    意大利: 'IT',
    西班牙: 'ES',
    瑞士: 'CH',
    瑞典: 'SE'
}

function sanitizeIp(val) {
    const str = String(val ?? '').trim()
    return net.isIP(str) ? str : ''
}

const IP_PROVIDERS = [
    {
        name: 'ipinfo.io',
        url: 'https://ipinfo.io/json',
        parse(raw) {
            const d = JSON.parse(raw)
            if (!d?.country) return null
            return {
                ip: sanitizeIp(d.ip),
                countryCode: String(d.country).toUpperCase(),
                countryName: d.country,
                location: [d.country, d.region, d.city].filter(Boolean).join(' / '),
                isp: d.org || ''
            }
        }
    },
    {
        name: 'api.country.is',
        url: 'https://api.country.is/',
        parse(raw) {
            const d = JSON.parse(raw)
            if (!d?.country) return null
            return {
                ip: sanitizeIp(d.ip),
                countryCode: String(d.country).toUpperCase(),
                countryName: d.country,
                location: d.country,
                isp: ''
            }
        }
    },
    {
        name: 'myip.ipip.net',
        url: 'https://myip.ipip.net/json',
        parse(raw) {
            const d = JSON.parse(raw)
            const loc = Array.isArray(d?.data?.location) ? d.data.location.filter(Boolean) : []
            if (d?.ret !== 'ok' || !loc.length) return null
            const first = String(loc[0])
            const second = loc[1] ? String(loc[1]) : ''
            let countryCode = IPIP_COUNTRY_MAP[first] || null
            // 区分中国香港/台湾/澳门，避免误判为中国大陆 CN
            if (first === '中国' && (second === '香港' || second === '台湾' || second === '澳门')) {
                countryCode = IPIP_COUNTRY_MAP[second]
            }
            if (!countryCode) return null
            return {
                ip: sanitizeIp(d.data.ip),
                countryCode,
                countryName: first === '中国' && countryCode !== 'CN' ? second : first,
                location: loc.join(' / '),
                isp: loc[4] || ''
            }
        }
    }
]

export async function checkExitIp({ proxyUrl = null } = {}) {
    const errors = []
    for (const provider of IP_PROVIDERS) {
        try {
            const raw = await fetchJsonText(provider.url, proxyUrl, 6000)
            const parsed = provider.parse(raw)
            if (parsed && /^[A-Z]{2}$/.test(parsed.countryCode)) {
                return {
                    ok: true,
                    via: provider.name,
                    usedProxy: Boolean(proxyUrl),
                    proxyDisplay: sanitizeProxyForDisplay(proxyUrl),
                    ...parsed,
                    checkedAt: new Date().toISOString()
                }
            }
            errors.push(`${provider.name}: 返回数据缺少国家码`)
        } catch (err) {
            errors.push(`${provider.name}: ${sanitizeErrorMessage(err, proxyUrl)}`)
        }
    }
    return {
        ok: false,
        usedProxy: Boolean(proxyUrl),
        proxyDisplay: sanitizeProxyForDisplay(proxyUrl),
        ip: null,
        countryCode: null,
        countryName: null,
        location: null,
        isp: null,
        errors,
        checkedAt: new Date().toISOString()
    }
}

export async function evaluateGuard({ projectRoot = PROJECT_ROOT, force = false, targetSlot = null } = {}) {
    const guard = loadGuardConfig(projectRoot)
    const allAccounts = getActiveAccounts(projectRoot)
    const completion = getCompletionState(projectRoot, allAccounts)
    const loadedConfig = loadConfigSafe(projectRoot)
    const sessionPath =
        typeof loadedConfig?.data?.sessionPath === 'string' ? loadedConfig.data.sessionPath : 'sessions'
    const storedSessions = listStoredSessions(projectRoot, sessionPath)
    const rawEnv = readRawEnvMap(projectRoot)

    const checks = []
    const passedAccounts = []
    const skippedAccounts = []
    const blockedAccounts = []

    if (!force && !guard.enabled) {
        const blockReason = '每日自动运行护栏当前处于关闭状态（可在控制台「开机护栏」开启）。'
        checks.push({ name: '护栏开关', ok: false, detail: blockReason })
        return {
            allowed: false,
            partial: false,
            blockCode: 'GUARD_DISABLED',
            blockReason,
            guard,
            completion,
            accounts: allAccounts,
            passedAccounts,
            skippedAccounts,
            blockedAccounts,
            ipInfo: null,
            checks
        }
    }
    checks.push({ name: '护栏开关', ok: true, detail: '已启用' })

    const targetAccounts =
        targetSlot != null ? allAccounts.filter(a => Number(a.slot) === Number(targetSlot)) : allAccounts

    if (!targetAccounts.length) {
        const blockReason =
            targetSlot != null
                ? `未找到槽位 #${targetSlot} 对应的有效账号。`
                : '尚未在 .env 中配置有效微软邮箱账号，请先打开中文控制台添加账号。'
        checks.push({ name: '账号配置', ok: false, detail: blockReason })
        return {
            allowed: false,
            partial: false,
            blockCode: 'NO_ACCOUNTS',
            blockReason,
            guard,
            completion,
            accounts: allAccounts,
            passedAccounts,
            skippedAccounts,
            blockedAccounts,
            ipInfo: null,
            checks
        }
    }
    checks.push({
        name: '账号配置',
        ok: true,
        detail:
            targetSlot != null
                ? `单号模式：#${targetAccounts[0].slot} ${targetAccounts[0].email}`
                : `共 ${targetAccounts.length} 个账号待校验`
    })

    // 同一代理出口在单次护栏评估中缓存复用，避免重复请求 IP 接口
    const ipCache = new Map()
    let primaryIpInfo = null

    for (const acc of targetAccounts) {
        const emailKey = acc.email.trim().toLowerCase()
        const expectedCountry = resolveAccountExpectedCountry(acc, guard)
        const proxyUrl = buildProxyUrlFromAccount(acc, rawEnv)

        // 1. 按账号检查当日是否已完成
        if (!force && guard.skipIfCompletedToday && completion.completedMap[emailKey]) {
            const detail = `今日（${completion.today}）已完成，自动跳过`
            skippedAccounts.push({ slot: acc.slot, email: acc.email, reason: detail })
            checks.push({ name: `账号 #${acc.slot} (${acc.email})`, ok: true, detail })
            continue
        }

        // 2. 免密会话预检
        if (guard.requireSavedSessionWhenPasswordless && !acc.secrets?.PASSWORD) {
            const hasSession = storedSessions.sessions.some(
                s => s.email.toLowerCase() === emailKey && s.hasStorageState && (s.cookieCount ?? 0) > 0
            )
            if (!hasSession) {
                const reason = `免密账号 ${acc.email} 尚未建立本地登录会话，请在控制台点击「一键手动登录」。`
                blockedAccounts.push({
                    slot: acc.slot,
                    email: acc.email,
                    blockCode: 'SESSION_MISSING',
                    blockReason: reason
                })
                checks.push({ name: `账号 #${acc.slot} (${acc.email})`, ok: false, detail: reason })
                continue
            }
        }

        // 3. 独立出口 IP 归属国校验
        let accIpInfo = null
        if (guard.enforceCountryCheck) {
            const cacheKey = proxyUrl || '__DIRECT__'
            if (!ipCache.has(cacheKey)) {
                ipCache.set(cacheKey, await checkExitIp({ proxyUrl }))
            }
            accIpInfo = ipCache.get(cacheKey)
            if (!primaryIpInfo) primaryIpInfo = accIpInfo

            if (!accIpInfo.ok) {
                if (!guard.allowBypassWhenIpCheckOffline) {
                    const reason = `账号 ${acc.email} 无法探测出口 IP（${proxyUrl ? '独立代理可能未连通' : '网络未就绪或查询超时'}），已跳过以防跨区风险。`
                    blockedAccounts.push({
                        slot: acc.slot,
                        email: acc.email,
                        blockCode: 'IP_CHECK_FAILED',
                        blockReason: reason,
                        expectedCountry,
                        ipInfo: accIpInfo
                    })
                    checks.push({ name: `账号 #${acc.slot} (${acc.email})`, ok: false, detail: reason })
                    continue
                }
            } else if (accIpInfo.countryCode !== expectedCountry) {
                const reason = `账号 ${acc.email} 出口 IP 地区为 ${accIpInfo.countryCode}（${accIpInfo.ip || '未知 IP'}），与期望地区 ${expectedCountry} 不一致，已拦截以防触发跨区风控！`
                blockedAccounts.push({
                    slot: acc.slot,
                    email: acc.email,
                    blockCode: 'COUNTRY_MISMATCH',
                    blockReason: reason,
                    expectedCountry,
                    ipInfo: accIpInfo
                })
                checks.push({ name: `账号 #${acc.slot} (${acc.email})`, ok: false, detail: reason })
                continue
            }
        }

        passedAccounts.push({
            slot: acc.slot,
            email: acc.email,
            expectedCountry,
            proxyDisplay: sanitizeProxyForDisplay(proxyUrl),
            ipInfo: accIpInfo
        })
        checks.push({
            name: `账号 #${acc.slot} (${acc.email})`,
            ok: true,
            detail: accIpInfo?.ok
                ? `通过：出口 ${accIpInfo.countryCode}（${accIpInfo.ip}${accIpInfo.usedProxy ? ' · 代理' : ' · 直连'}）`
                : '校验通过'
        })
    }

    const allowed = passedAccounts.length > 0
    const partial = allowed && blockedAccounts.length > 0

    let blockCode = null
    let blockReason = null
    if (!allowed) {
        if (blockedAccounts.length > 0) {
            blockCode = blockedAccounts[0].blockCode
            blockReason = blockedAccounts.map(b => b.blockReason).join('；')
        } else if (skippedAccounts.length > 0) {
            blockCode = 'ALREADY_COMPLETED_TODAY'
            blockReason =
                targetSlot != null
                    ? `账号 #${skippedAccounts[0].slot} (${skippedAccounts[0].email}) 今日已完成，自动跳过。`
                    : `今日（${completion.today}）全部 ${skippedAccounts.length} 个账号均已完成，按当日防重跑规则跳过。`
        }
    }

    return {
        allowed,
        partial,
        blockCode,
        blockReason,
        guard,
        completion,
        accounts: allAccounts,
        passedAccounts,
        skippedAccounts,
        blockedAccounts,
        ipInfo: primaryIpInfo,
        checks
    }
}

export function sendWindowsNotification(title, message, level = 'Info') {
    if (process.platform !== 'win32') return
    const safeTitle = String(title ?? '').slice(0, 120).replace(/'/g, "''")
    const safeMsg = String(message ?? '').slice(0, 260).replace(/'/g, "''")
    const icon = level === 'Error' ? 'Error' : level === 'Warning' ? 'Warning' : 'Info'
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::${icon}
$n.BalloonTipTitle = '${safeTitle}'
$n.BalloonTipText = '${safeMsg}'
$n.Visible = $true
$n.ShowBalloonTip(7000)
Start-Sleep -Seconds 8
$n.Dispose()
`.trim()
    try {
        const child = spawn(
            resolveSystemBin('powershell.exe'),
            ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps],
            {
                detached: true,
                stdio: 'ignore',
                windowsHide: true
            }
        )
        child.on('error', () => {})
        child.unref()
    } catch {}
}

const PID_VERIFY_TTL_MS = 15000
const pidVerifyCache = new Map()

const CURRENT_NODE_EXE = path.basename(process.execPath || (process.platform === 'win32' ? 'node.exe' : 'node'))

function queryProcessExeWin32(pid) {
    try {
        const out = execFileSync(
            resolveSystemBin('tasklist.exe'),
            ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
            { encoding: 'utf8', timeout: 2500, windowsHide: true }
        )
        for (const line of String(out || '').split(/\r?\n/)) {
            const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
            if (match && Number(match[2]) === pid) {
                return { status: 'found', exe: match[1].toLowerCase() }
            }
        }
        return { status: 'not-found', exe: null }
    } catch {
        // 高负载下 tasklist 超时或偶发失败：保守视为未知，不直接判定进程死亡
        return { status: 'error', exe: null }
    }
}

export function isPidAlive(pid, expectedExe = CURRENT_NODE_EXE, { bypassCache = false } = {}) {
    const n = Number(pid)
    if (!Number.isInteger(n) || n <= 0) return false
    try {
        process.kill(n, 0)
    } catch {
        pidVerifyCache.delete(n)
        return false
    }

    const normalizedExpected = String(expectedExe || CURRENT_NODE_EXE).trim().toLowerCase()
    if (n === process.pid) {
        return path.basename(process.execPath).toLowerCase() === normalizedExpected
    }
    if (process.platform !== 'win32') return true
    const cached = pidVerifyCache.get(n)
    if (!bypassCache && cached && Date.now() - cached.verifiedAt < PID_VERIFY_TTL_MS) {
        return cached.exe === normalizedExpected
    }

    const queried = queryProcessExeWin32(n)
    if (queried.status === 'found') {
        if (queried.exe === normalizedExpected) {
            pidVerifyCache.set(n, { exe: queried.exe, verifiedAt: Date.now() })
            return true
        }
        pidVerifyCache.delete(n)
        return false
    }
    if (queried.status === 'error') {
        // process.kill(pid, 0) 已确认存活且 tasklist 异常，保守视为存活避免误删有效锁
        return true
    }

    pidVerifyCache.delete(n)
    return false
}

export function getGuardLogPath(projectRoot = PROJECT_ROOT, dateKey = todayKey()) {
    return path.join(projectRoot, 'logs', `guard-${dateKey}.log`)
}

export function getRunLockPath(projectRoot = PROJECT_ROOT) {
    return path.join(projectRoot, 'logs', 'guard-run.lock')
}

export function readActiveRunLock(projectRoot = PROJECT_ROOT) {
    const lockPath = getRunLockPath(projectRoot)
    if (!fs.existsSync(lockPath)) return null
    let rawText
    let parsed
    try {
        rawText = fs.readFileSync(lockPath, 'utf8')
        parsed = JSON.parse(rawText)
    } catch {
        // 可能撞上其他进程刚刚创建/写入的瞬间（EBUSY 或半截 JSON）：仅对超过 5 秒的损坏锁文件执行清理
        try {
            const st = fs.statSync(lockPath)
            if (Date.now() - st.mtimeMs > 5000) {
                fs.unlinkSync(lockPath)
            }
        } catch {}
        return null
    }

    const pid = Number(parsed?.pid)
    const childPid = parsed?.childPid != null ? Number(parsed.childPid) : null
    const expectedExe = typeof parsed?.exe === 'string' && parsed.exe.trim() ? parsed.exe.trim() : CURRENT_NODE_EXE
    const pidAlive = isPidAlive(pid, expectedExe)
    const childAlive = childPid != null && isPidAlive(childPid, expectedExe)
    if (pidAlive || childAlive) {
        return {
            pid: Number.isInteger(pid) && pid > 0 ? pid : null,
            childPid: Number.isInteger(childPid) && childPid > 0 ? childPid : null,
            exe: expectedExe,
            pidAlive,
            childAlive,
            source: parsed?.source === 'console' ? 'console' : 'guard',
            startedAt: parsed?.startedAt || null,
            logFile: parsed?.logFile || null
        }
    }

    // 仅在明确解析出 JSON 且确认持锁进程与子进程均已退出后才删锁
    try {
        if (fs.readFileSync(lockPath, 'utf8') === rawText) {
            fs.unlinkSync(lockPath)
        }
    } catch {}
    return null
}

export function acquireRunLock({
    projectRoot = PROJECT_ROOT,
    source = 'guard',
    pid = process.pid,
    childPid = null,
    logFile = null
} = {}) {
    const lockPath = getRunLockPath(projectRoot)
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })

    const startedAt = new Date().toISOString()
    const payload = JSON.stringify(
        {
            pid,
            childPid,
            exe: CURRENT_NODE_EXE,
            source,
            startedAt,
            logFile
        },
        null,
        2
    )

    for (let attempt = 0; attempt < 2; attempt++) {
        const existing = readActiveRunLock(projectRoot)
        if (existing) {
            if (existing.pid === pid && existing.source === source) {
                return { acquired: true, lock: existing }
            }
            return { acquired: false, existing }
        }
        try {
            fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' })
            return {
                acquired: true,
                lock: { pid, childPid, exe: CURRENT_NODE_EXE, source, startedAt, logFile }
            }
        } catch (err) {
            if (err?.code !== 'EEXIST') throw err
        }
    }

    const existing = readActiveRunLock(projectRoot)
    return existing ? { acquired: false, existing } : { acquired: false, existing: null }
}

export function updateRunLock(patch, { projectRoot = PROJECT_ROOT, expectedPid = process.pid } = {}) {
    const lockPath = getRunLockPath(projectRoot)
    if (!fs.existsSync(lockPath)) return false
    try {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
        if (expectedPid != null && Number(current?.pid) !== Number(expectedPid)) return false
        const next = { exe: CURRENT_NODE_EXE, ...current, ...patch }
        writeFileAtomicSync(lockPath, JSON.stringify(next, null, 2))
        return true
    } catch {
        return false
    }
}

export function releaseRunLock({ projectRoot = PROJECT_ROOT, expectedPid = process.pid, expectedSource = null } = {}) {
    const lockPath = getRunLockPath(projectRoot)
    if (!fs.existsSync(lockPath)) return false
    try {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
        if (expectedPid != null && Number(current?.pid) !== Number(expectedPid)) return false
        if (expectedSource && current?.source !== expectedSource) return false
        fs.unlinkSync(lockPath)
        return true
    } catch {
        return false
    }
}

export function stopProcessTree(pid, expectedExe = CURRENT_NODE_EXE) {
    const n = Number(pid)
    if (!Number.isInteger(n) || n <= 0 || !isPidAlive(n, expectedExe, { bypassCache: true })) {
        return Promise.resolve(false)
    }
    if (process.platform === 'win32') {
        return new Promise(resolve => {
            execFile(
                resolveSystemBin('taskkill.exe'),
                ['/PID', String(n), '/T', '/F'],
                { timeout: 8000, windowsHide: true },
                err => {
                    resolve(!err || !isPidAlive(n, expectedExe, { bypassCache: true }))
                }
            )
        })
    }
    try {
        process.kill(n, 'SIGTERM')
        return Promise.resolve(true)
    } catch {
        return Promise.resolve(false)
    }
}

export async function stopExternalGuard(projectRoot = PROJECT_ROOT, { allowOrphanConsole = false } = {}) {
    const active = readActiveRunLock(projectRoot)
    if (!active) {
        return { stopped: false, reason: '没有正在运行的后台任务。' }
    }
    const isAllowed =
        active.source === 'guard' ||
        (allowOrphanConsole && active.source === 'console' && active.pid !== process.pid)
    if (!isAllowed) {
        return { stopped: false, reason: '没有正在运行的开机定时任务。' }
    }
    const expectedExe = active.exe || CURRENT_NODE_EXE
    if (active.childPid) await stopProcessTree(active.childPid, expectedExe)
    if (active.pid && active.pid !== process.pid) await stopProcessTree(active.pid, expectedExe)
    try {
        const lockPath = getRunLockPath(projectRoot)
        if (
            fs.existsSync(lockPath) &&
            (!active.pid || !isPidAlive(active.pid, expectedExe, { bypassCache: true })) &&
            (!active.childPid || !isPidAlive(active.childPid, expectedExe, { bypassCache: true }))
        ) {
            const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
            if (Number(current?.pid) === Number(active.pid) && current?.startedAt === active.startedAt) {
                fs.unlinkSync(lockPath)
            }
        }
    } catch {}
    return { stopped: true, source: active.source, pid: active.pid, childPid: active.childPid }
}

function appendGuardLog(line) {
    const runDateKey = todayKey()
    const logPath = getGuardLogPath(PROJECT_ROOT, runDateKey)
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
    const text = `[${stamp}] ${line}`
    console.log(text)
    try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true })
        fs.appendFileSync(logPath, text + '\n', 'utf8')
    } catch {}
}

async function runCli() {
    process.stdout?.on?.('error', () => {})
    process.stderr?.on?.('error', () => {})
    ensureLocalConfigFiles(PROJECT_ROOT)
    const pruned = pruneOldLogs(PROJECT_ROOT, 14)
    const prunedDiag = pruneOldDiagnostics(PROJECT_ROOT, 14, 20)

    const argv = process.argv.slice(2)
    const dryRun = argv.includes('--dry-run')
    const force = argv.includes('--force')
    const slotIdx = argv.indexOf('--slot')
    let targetSlot = null
    if (slotIdx !== -1) {
        const rawSlot = argv[slotIdx + 1]
        const parsedSlot = Number(rawSlot)
        if (!rawSlot || !Number.isInteger(parsedSlot) || parsedSlot < 1) {
            appendGuardLog(`[ERROR] 无效的 --slot 参数：${rawSlot ?? '(空)'}（必须为正整数）。`)
            process.exit(1)
        }
        targetSlot = parsedSlot
    }
    const runDateKey = todayKey()
    const logPath = getGuardLogPath(PROJECT_ROOT, runDateKey)

    if (pruned > 0) {
        appendGuardLog(`[CLEANUP] 已自动清理 ${pruned} 个超过 14 天的历史日志文件。`)
    }
    if (prunedDiag > 0) {
        appendGuardLog(`[CLEANUP] 已自动清理 ${prunedDiag} 个过期或超额的诊断快照目录。`)
    }

    if (!dryRun) {
        const lockRes = acquireRunLock({
            projectRoot: PROJECT_ROOT,
            source: 'guard',
            pid: process.pid,
            logFile: logPath
        })
        if (!lockRes.acquired) {
            const from = lockRes.existing?.source === 'console' ? '中文控制台' : '另一个开机护栏进程'
            const holderPid = lockRes.existing?.childPid || lockRes.existing?.pid || '未知'
            appendGuardLog(`[SKIP] 检测到已有任务正在运行（来源=${from}，PID=${holderPid}），已跳过本次重复启动。`)
            process.exit(0)
        }
    }

    let activeChild = null
    const cleanup = () => {
        if (!dryRun) {
            releaseRunLock({ projectRoot: PROJECT_ROOT, expectedPid: process.pid, expectedSource: 'guard' })
        }
    }
    process.on('exit', cleanup)
    const handleSignal = sig => {
        appendGuardLog(`[WARN] 收到中断信号 ${sig}，正在停止任务并释放互斥锁...`)
        if (activeChild?.pid) {
            void stopProcessTree(activeChild.pid).finally(() => {
                cleanup()
                process.exit(130)
            })
        } else {
            cleanup()
            process.exit(130)
        }
    }
    process.on('SIGINT', () => handleSignal('SIGINT'))
    process.on('SIGTERM', () => handleSignal('SIGTERM'))

    appendGuardLog(`开始执行每日多账号护栏检查（dryRun=${dryRun}, force=${force}, slot=${targetSlot ?? 'ALL'}）`)
    const result = await evaluateGuard({ projectRoot: PROJECT_ROOT, force, targetSlot })
    for (const c of result.checks) {
        appendGuardLog(`[CHECK] ${c.name}: ${c.ok ? '通过' : '拦截'} - ${c.detail}`)
    }

    if (dryRun) {
        console.log(JSON.stringify(result, null, 2))
        process.exit(result.allowed ? 0 : 2)
    }

    if (!result.allowed) {
        appendGuardLog(`[BLOCKED] code=${result.blockCode} | ${result.blockReason}`)
        if (
            result.guard.notifyOnGuardBlock &&
            result.blockCode !== 'ALREADY_COMPLETED_TODAY' &&
            result.blockCode !== 'GUARD_DISABLED'
        ) {
            sendWindowsNotification('Microsoft Rewards 护栏已拦截', result.blockReason, 'Warning')
        }
        process.exit(result.blockCode === 'ALREADY_COMPLETED_TODAY' || result.blockCode === 'GUARD_DISABLED' ? 0 : 2)
    }

    if (result.partial) {
        const skippedMsg = result.blockedAccounts.map(b => `${b.email}(${b.blockCode})`).join('、')
        appendGuardLog(`[WARN] 部分账号未通过护栏已跳过：${skippedMsg}；将继续运行通过校验的 ${result.passedAccounts.length} 个账号。`)
        if (result.guard.notifyOnGuardBlock) {
            sendWindowsNotification(
                'Microsoft Rewards 已跳过异常账号',
                `已跳过：${skippedMsg}，其余 ${result.passedAccounts.length} 个账号继续运行。`,
                'Warning'
            )
        }
    }

    const distEntry = path.join(PROJECT_ROOT, 'dist', 'index.js')
    if (!fs.existsSync(distEntry)) {
        const msg = '未找到 dist/index.js，请先执行 npm run build。'
        appendGuardLog(`[ERROR] ${msg}`)
        sendWindowsNotification('Microsoft Rewards 启动失败', msg, 'Error')
        process.exit(1)
    }

    // 启动前清除全局 last-success.txt（避免本次补跑部分未完成账号时被 dist/index.js 误跳过）
    clearGlobalLastSuccessIfToday(PROJECT_ROOT)

    const slotsToRun = result.passedAccounts.map(a => a.slot)
    appendGuardLog(
        `护栏放行 ${slotsToRun.length} 个账号（${result.passedAccounts.map(a => `#${a.slot} ${a.email}`).join('、')}），启动主任务 dist/index.js ...`
    )

    const childEnv = {
        ...process.env,
        ...buildRunEnvForSlots(PROJECT_ROOT, slotsToRun),
        FORCE_COLOR: '0',
        NO_COLOR: '1'
    }

    const runState = createRunState()
    const streamBufs = { stdout: '', stderr: '' }
    let sawBotWarning = false
    let sawLoginError = false
    const BOT_WARNING_RE = /Fraud_UserWarning|BotScore|ACCOUNT_LOCKED|\baccount\s+locked\b|账户已被锁定/i
    const LOGIN_ERROR_RE = /未配置密码|Login failed|LOGIN.*致命错误|无法返回登录方式/i

    const processLine = (source, rawLine) => {
        const line = rawLine.replace(/\r$/, '')
        if (!line.trim()) return
        if (BOT_WARNING_RE.test(line)) sawBotWarning = true
        if (LOGIN_ERROR_RE.test(line)) sawLoginError = true
        const entry = parseLogLine(line, source)
        applyLogToRunState(runState, entry)
    }

    const flushStream = source => {
        const rest = streamBufs[source]
        streamBufs[source] = ''
        if (rest) processLine(source, rest)
    }

    const exitCode = await new Promise(resolve => {
        const child = spawn(process.execPath, [distEntry], {
            cwd: PROJECT_ROOT,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        })
        activeChild = child
        if (child.pid) {
            updateRunLock({ childPid: child.pid }, { projectRoot: PROJECT_ROOT, expectedPid: process.pid })
        }

        let settled = false
        const finishChild = code => {
            if (settled) return
            settled = true
            flushStream('stdout')
            flushStream('stderr')
            activeChild = null
            resolve(code ?? 1)
        }

        const handleChunk = (source, chunk) => {
            const text = chunk.toString('utf8')
            process.stdout.write(text)
            try {
                fs.appendFileSync(logPath, text, 'utf8')
            } catch {}
            if (BOT_WARNING_RE.test(text)) sawBotWarning = true
            if (LOGIN_ERROR_RE.test(text)) sawLoginError = true

            streamBufs[source] += text
            let idx
            while ((idx = streamBufs[source].indexOf('\n')) !== -1) {
                const line = streamBufs[source].slice(0, idx)
                streamBufs[source] = streamBufs[source].slice(idx + 1)
                processLine(source, line)
            }
        }

        child.stdout?.on('data', chunk => handleChunk('stdout', chunk))
        child.stderr?.on('data', chunk => handleChunk('stderr', chunk))
        child.once('error', err => {
            appendGuardLog(`[ERROR] 子进程异常: ${err.message}`)
            finishChild(1)
        })
        child.once('close', code => {
            finishChild(code)
        })
    })

    // 按账号精确标记今日已完成状态（邮箱大小写归一化查找；按任务启动日期 runDateKey 归属，防止跨午夜错标次日）
    const accountStatsByLower = new Map(
        Object.entries(runState.accounts || {}).map(([k, v]) => [String(k).trim().toLowerCase(), v])
    )
    const getAccountStat = email => accountStatsByLower.get(String(email || '').trim().toLowerCase())

    const succeededEmails = []
    const searchIncompleteEmails = []
    for (const acc of result.passedAccounts) {
        const stat = getAccountStat(acc.email)
        if (stat?.searchIncomplete === true) {
            searchIncompleteEmails.push(acc.email)
            continue
        }
        if (stat?.success === true && stat?.skipped !== true) {
            markAccountCompletedToday(PROJECT_ROOT, acc.email, {
                dateKey: runDateKey,
                collected: stat.collectedPoints ?? stat.live?.gained ?? 0,
                balance: stat.finalPoints ?? stat.live?.balance ?? null
            })
            succeededEmails.push(acc.email)
        }
    }
    // 兜底：仅当确认主引擎正常输出了 RUN-END 且无任何报错/风控/跳过/冷却待补刷时才补充标记，
    // 避免日志过滤或异常静默退出时将失败账号误标为今日已完成
    if (
        exitCode === 0 &&
        runState.finished === true &&
        !sawBotWarning &&
        !sawLoginError &&
        succeededEmails.length === 0 &&
        searchIncompleteEmails.length === 0
    ) {
        for (const acc of result.passedAccounts) {
            const stat = getAccountStat(acc.email)
            if (stat?.success !== false && stat?.skipped !== true && stat?.partial !== true && !stat?.searchIncomplete) {
                markAccountCompletedToday(PROJECT_ROOT, acc.email, {
                    dateKey: runDateKey,
                    collected: stat?.live?.gained ?? 0,
                    balance: stat?.live?.balance ?? null
                })
                succeededEmails.push(acc.email)
            }
        }
    }

    const allDoneNow = syncGlobalLastSuccess(PROJECT_ROOT, result.accounts, runDateKey)
    appendGuardLog(
        `主任务结束，退出码=${exitCode} | 本次成功=${succeededEmails.length}/${result.passedAccounts.length}` +
            (searchIncompleteEmails.length ? ` | 搜索冷却待补刷=${searchIncompleteEmails.length}` : '') +
            ` | 全部账号今日均完成=${allDoneNow}`
    )

    if (sawBotWarning) {
        sendWindowsNotification(
            'Microsoft Rewards 风控预警',
            '日志中出现微软异常/Bot 提示，任务已中止，请暂缓自动运行并检查账号状态。',
            'Error'
        )
    } else if (sawLoginError) {
        sendWindowsNotification(
            'Microsoft Rewards 需要重新登录',
            '部分账号本地免密会话可能已过期，请打开中文控制台重新手动登录。',
            'Warning'
        )
    } else if (exitCode === 0) {
        if (result.guard.notifyOnFinish) {
            const msg = searchIncompleteEmails.length
                ? `本次 ${succeededEmails.length} 个账号已完成，另有 ${searchIncompleteEmails.length} 个账号遇到搜索冷却暂未拿满搜索分（已保留待补刷状态，可隔几小时后补跑）。`
                : result.partial
                  ? `本次 ${succeededEmails.length} 个正常账号已完成，另有 ${result.blockedAccounts.length} 个异常账号已跳过。`
                  : `本次 ${succeededEmails.length} 个账号任务已安全结束，可打开控制台查看明细。`
            sendWindowsNotification(
                searchIncompleteEmails.length ? 'Microsoft Rewards 部分账号待补刷' : 'Microsoft Rewards 今日任务完成',
                msg,
                searchIncompleteEmails.length ? 'Warning' : 'Info'
            )
        }
    } else if (result.guard.notifyOnFinish) {
        sendWindowsNotification(
            'Microsoft Rewards 运行异常',
            `任务退出码 ${exitCode}，请查看 logs/guard-${todayKey()}.log 或在控制台排查。`,
            'Warning'
        )
    }

    process.exit(exitCode)
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirect) {
    runCli().catch(err => {
        appendGuardLog(`[FATAL] ${err instanceof Error ? err.stack || err.message : String(err)}`)
        process.exit(1)
    })
}
