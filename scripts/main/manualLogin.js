/* global window, document */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { FingerprintGenerator } from 'fingerprint-generator'
import { newInjectedContext } from 'fingerprint-injector'
import ms from 'ms'
import { chromium } from 'patchright'

import {
    buildProxyConfig,
    closeSessionDb,
    ensureSessionSchema,
    findUnknownOptions,
    findAccountByEmail,
    getDirname,
    getProjectRoot,
    getSessionDbPath,
    loadAccountsFromEnv,
    loadConfig,
    loadResolvedRegionRow,
    loadSessionRow,
    log,
    openSessionDb,
    parseArgs,
    resolveEmailArgument,
    saveSessionRow
} from '../utils.js'

const REWARDS_LOGIN_URL = 'https://rewards.bing.com/auth/login'
const REWARDS_HOST = 'rewards.bing.com'
const STABLE_REWARDS_MS = 5000
const POLL_INTERVAL_MS = 250

const MANUAL_CONFIG_ENV_OVERRIDES = [
    { env: 'CONFIG_GLOBAL_TIMEOUT', path: ['globalTimeout'], type: 'string' },
    { env: 'CONFIG_EXPERIMENTAL_BLOCK_MEDIA', path: ['experimental', 'blockMedia'], type: 'bool' },
    {
        env: 'CONFIG_PROXY_IGNORE_CERTIFICATE_ERRORS',
        path: ['proxy', 'ignoreCertificateErrors'],
        type: 'bool'
    }
]

const BROWSER_ARGS = [
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-save-password-bubble',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding'
]

const __dirname = getDirname(import.meta.url)
const projectRoot = getProjectRoot(__dirname)

function printHelp() {
    console.log(`
Microsoft Rewards manual login

Usage:
  npm run manual-login -- <account-email> [--platform mobile|desktop|both] [--fresh]
  npm run manual-login -- --email <account-email> [--platform mobile|desktop|both] [--fresh]

Options:
  --email       Optional named form of the account email.
  --platform    Session to create. Defaults to mobile; "both" opens them sequentially.
  --fresh       Do not restore existing cookies. An enabled saved fingerprint is still reused.
  --help        Show this help.

Examples:
  npm run manual-login -- user@example.com
  npm run manual-login -- user@example.com --platform desktop
  npm run manual-login -- user@example.com --platform mobile
  npm run manual-login -- --email user@example.com --platform both --fresh

The browser stays open while you sign in manually. Once it remains on a
Microsoft Rewards page for five continuous seconds, the session is saved and
the browser closes automatically.
`)
}

function failUsage(message) {
    log('ERROR', message)
    printHelp()
    process.exit(1)
}

export function parsePlatforms(value) {
    if (value === undefined) return ['mobile']
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('--platform requires mobile, desktop, or both after it')
    }

    const platform = value.trim().toLowerCase()
    if (platform === 'mobile') return ['mobile']
    if (platform === 'desktop') return ['desktop']
    if (platform === 'both') return ['mobile', 'desktop']
    throw new Error('--platform must be mobile, desktop, or both')
}

export function isRewardsPage(rawUrl) {
    try {
        const url = new URL(rawUrl)
        const pathname = (url.pathname.replace(/\/+$/, '') || '/').toLowerCase()
        if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== REWARDS_HOST) return false
        if (pathname.startsWith('/auth') || pathname === '/welcome' || pathname.startsWith('/welcome/')) return false
        return true
    } catch {
        return false
    }
}

const AUTH_COOKIE_NAMES = new Set(['_U', 'ANON', 'WLSSC', 'MSPAuth', 'MSPProf', 'RPSSecAuth', 'KievRPSSecAuth'])

async function isAuthenticatedRewardsPage(page) {
    if (!isRewardsPage(page.url())) return false
    try {
        const cookies = await page.context().cookies(['https://rewards.bing.com', 'https://www.bing.com', 'https://login.live.com'])
        const hasAuthCookie = cookies.some(c => AUTH_COOKIE_NAMES.has(c.name) && Boolean(c.value))
        const hasDashboardMarker = await page
            .evaluate(() => {
                return Boolean(
                    document.querySelector('section#dailyset') ||
                        document.querySelector('[data-testid="available-points"]') ||
                        document.querySelector('#balanceToolTipDiv') ||
                        document.querySelector('mee-rewards-dashboard')
                )
            })
            .catch(() => false)
        return hasDashboardMarker || hasAuthCookie
    } catch {
        return false
    }
}

function setConfigValue(config, pathParts, value) {
    let current = config
    for (const key of pathParts.slice(0, -1)) {
        if (!current[key] || typeof current[key] !== 'object' || Array.isArray(current[key])) current[key] = {}
        current = current[key]
    }
    current[pathParts.at(-1)] = value
}

export function applyManualConfigEnvOverrides(rawConfig, env = process.env) {
    const config = structuredClone(rawConfig)
    const applied = []

    for (const override of MANUAL_CONFIG_ENV_OVERRIDES) {
        const raw = env[override.env]
        if (raw === undefined || raw === '') continue

        let value = raw
        if (override.type === 'bool') {
            if (raw !== 'true' && raw !== 'false') {
                throw new Error(`${override.env} expects true or false, got '${raw}'.`)
            }
            value = raw === 'true'
        }

        setConfigValue(config, override.path, value)
        applied.push(override.env)
    }

    return { config, applied }
}

export function resolveGlobalTimeoutMs(value) {
    const timeout = typeof value === 'number' ? value : ms(String(value))
    if (!Number.isFinite(timeout) || timeout < 0) {
        throw new Error(`config.globalTimeout must be a non-negative duration, got '${value}'`)
    }
    return timeout
}

function normalizeCountry(value) {
    if (!value) return undefined
    const country = String(value).trim().toUpperCase()
    return /^[A-Z]{2}$/.test(country) ? country : undefined
}

function resolveLocale(account, resolvedCountry) {
    const languageTag = new Intl.Locale(account.langCode || 'en').toString()
    const parsed = new Intl.Locale(languageTag)
    const language = parsed.language.toLowerCase()
    const configuredCountry =
        account.geoLocale.toLowerCase() === 'auto' ? undefined : normalizeCountry(account.geoLocale)
    const country = configuredCountry ?? normalizeCountry(resolvedCountry) ?? normalizeCountry(parsed.region)
    const locale = country ? new Intl.Locale(languageTag, { region: country }).toString() : parsed.toString()
    const acceptedLocales = locale.toLowerCase() === language ? [language] : [locale, language]

    return { locale, acceptedLocales }
}

function fingerprintMatchesLocale(fingerprint, locale) {
    try {
        const navigatorLocale = new Intl.Locale(fingerprint.fingerprint.navigator.language).toString()
        const acceptLanguage = Object.entries(fingerprint.headers).find(
            ([name]) => name.toLowerCase() === 'accept-language'
        )?.[1]
        const headerLocale = acceptLanguage?.split(',')[0]?.trim()

        return (
            navigatorLocale.toLowerCase() === locale.locale.toLowerCase() &&
            new Intl.Locale(headerLocale).toString().toLowerCase() === locale.locale.toLowerCase()
        )
    } catch {
        return false
    }
}

function fingerprintMatchesPlatform(fingerprint, isMobile) {
    try {
        const ua = fingerprint?.fingerprint?.navigator?.userAgent || ''
        if (!ua) return false
        const secChMobile = Object.entries(fingerprint.headers || {}).find(
            ([name]) => name.toLowerCase() === 'sec-ch-ua-mobile'
        )?.[1]?.trim()

        if (isMobile) {
            if (!/\bMobile\b/i.test(ua) || !/\bEdgA\/\d+/i.test(ua) || /Nexus 5\b/i.test(ua)) return false
            const androidMatch = /Android\s+(\d+)/i.exec(ua)
            if (androidMatch && Number(androidMatch[1]) < 10) return false
            if (secChMobile === '?0') return false
            return true
        }

        if (/\bMobile\b/i.test(ua) || /\bEdgA\/\d+/i.test(ua) || /HeadlessChrome/i.test(ua)) return false
        if (secChMobile === '?1') return false
        return true
    } catch {
        return false
    }
}

function createFingerprint(isMobile, locale) {
    const hostOs = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'windows'
    const fp = new FingerprintGenerator().getFingerprint({
        devices: isMobile ? ['mobile'] : ['desktop'],
        operatingSystems: isMobile ? ['android'] : [hostOs],
        browsers: [{ name: 'edge' }],
        locales: locale.acceptedLocales
    })

    if (isMobile && !fingerprintMatchesPlatform(fp, true)) {
        const existingUa = fp.fingerprint?.navigator?.userAgent || ''
        const chromeMajor = (/Chrome\/(\d+)/i.exec(existingUa)?.[1]) || '143'
        const edgeVersion = (/EdgA?\/([\d.]+)/i.exec(existingUa)?.[1]) || `${chromeMajor}.0.0.0`
        const edgeMajor = edgeVersion.split('.')[0] || chromeMajor
        const androidVersion = 10 + Math.floor(Math.random() * 6)
        const normalizedUa = `Mozilla/5.0 (Linux; Android ${androidVersion}; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Mobile Safari/537.36 EdgA/${edgeVersion}`

        fp.fingerprint.navigator.userAgent = normalizedUa
        fp.fingerprint.navigator.appVersion = normalizedUa.replace(
            `${fp.fingerprint.navigator.appCodeName || 'Mozilla'}/`,
            ''
        )
        fp.fingerprint.navigator.userAgentData = {
            ...(fp.fingerprint.navigator.userAgentData || {}),
            isMobile: true,
            mobile: true,
            platform: 'Android',
            platformVersion: `${androidVersion}.0.0`,
            architecture: '',
            bitness: '',
            model: 'Pixel 8',
            brands: [
                { brand: 'Microsoft Edge', version: edgeMajor },
                { brand: 'Not=A?Brand', version: '99' },
                { brand: 'Chromium', version: chromeMajor }
            ],
            fullVersionList: [
                { brand: 'Microsoft Edge', version: edgeVersion },
                { brand: 'Not=A?Brand', version: '99.0.0.0' },
                { brand: 'Chromium', version: `${chromeMajor}.0.0.0` }
            ]
        }
        fp.headers['user-agent'] = normalizedUa
        fp.headers['sec-ch-ua'] = `"Microsoft Edge";v="${edgeMajor}", "Not=A?Brand";v="99", "Chromium";v="${chromeMajor}"`
        fp.headers['sec-ch-ua-full-version-list'] =
            `"Microsoft Edge";v="${edgeVersion}", "Not=A?Brand";v="99.0.0.0", "Chromium";v="${chromeMajor}.0.0.0"`
        fp.headers['sec-ch-ua-mobile'] = '?1'
        fp.headers['sec-ch-ua-platform'] = '"Android"'
        fp.headers['sec-ch-ua-platform-version'] = `"${androidVersion}.0.0"`
        fp.headers['sec-ch-ua-arch'] = '""'
        fp.headers['sec-ch-ua-bitness'] = '""'
        fp.headers['sec-ch-ua-model'] = '"Pixel 8"'
    }

    return fp
}

function loadStoredSession(dbPath, email, platform, fresh) {
    if (!fs.existsSync(dbPath)) return { storageState: null, fingerprint: null, resolvedCountry: undefined }

    const db = openSessionDb(dbPath, { readonly: true })
    try {
        let session = null
        try {
            session = loadSessionRow(db, email, platform)
        } catch (error) {
            if (!String(error?.message ?? error).includes('no such table: sessions')) throw error
        }
        return {
            storageState: fresh ? null : (session?.storageState ?? null),
            fingerprint: session?.fingerprint ?? null,
            resolvedCountry: loadResolvedRegionRow(db, email)
        }
    } finally {
        closeSessionDb(db)
    }
}

async function waitForStableRewardsPage(page, browser) {
    let stableSince = null
    let lastReportedSecond = -1

    while (browser.isConnected()) {
        if (page.isClosed()) throw new Error('Browser page was closed before login completed')

        if (await isAuthenticatedRewardsPage(page)) {
            if (stableSince === null) {
                stableSince = Date.now()
                lastReportedSecond = 0
                log('INFO', 'Authenticated Rewards page detected; verifying it remains open for 5 seconds...')
            }

            const elapsed = Date.now() - stableSince
            const elapsedSecond = Math.min(5, Math.floor(elapsed / 1000))
            if (elapsedSecond > lastReportedSecond && elapsedSecond < 5) {
                lastReportedSecond = elapsedSecond
                log('INFO', `Rewards page stable for ${elapsedSecond}/5 seconds`)
            }
            if (elapsed >= STABLE_REWARDS_MS) return
        } else if (stableSince !== null) {
            stableSince = null
            lastReportedSecond = -1
            log('INFO', 'Rewards-page timer reset because navigation continued')
        }

        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
    }

    throw new Error('Browser was closed before login completed')
}

function saveManualSession(dbPath, email, platform, storageState, fingerprint, persistFingerprint) {
    const sessionDir = path.dirname(dbPath)
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
    try {
        fs.chmodSync(sessionDir, 0o700)
    } catch {}

    const db = openSessionDb(dbPath)
    try {
        ensureSessionSchema(db)
        saveSessionRow(db, email, platform, storageState, fingerprint, persistFingerprint)
        try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        } catch {}
    } finally {
        closeSessionDb(db)
    }

    try {
        fs.chmodSync(dbPath, 0o600)
    } catch {}
}

async function runPlatform({ account, config, dbPath, platform, fresh }) {
    const isMobile = platform === 'mobile'
    const stored = loadStoredSession(dbPath, account.email, platform, fresh)
    const locale = resolveLocale(account, stored.resolvedCountry)
    const savesFingerprint = isMobile ? account.saveFingerprint.mobile : account.saveFingerprint.desktop
    const canReuseFingerprint =
        savesFingerprint &&
        stored.fingerprint &&
        fingerprintMatchesLocale(stored.fingerprint, locale) &&
        fingerprintMatchesPlatform(stored.fingerprint, isMobile)
    const fingerprint = canReuseFingerprint ? stored.fingerprint : createFingerprint(isMobile, locale)
    const screen = fingerprint.fingerprint.screen
    const proxy = buildProxyConfig(account)

    if (account.proxy.url && !proxy) {
        throw new Error('Account proxy is configured but invalid (needs proxy URL and port)')
    }

    if (!savesFingerprint) {
        log(
            'WARN',
            `ACCOUNT_N_SAVE_FINGERPRINT_${platform.toUpperCase()} is disabled. Enable it so automated runs reuse this manual-login fingerprint.`
        )
    }

    log('INFO', `Opening ${platform} manual login for ${account.email}`)
    log(
        'INFO',
        `Locale: ${locale.locale} | Proxy: ${proxy ? 'yes' : 'no'} | Existing cookies: ${stored.storageState?.cookies?.length ?? 0}`
    )

    const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0
    const sandboxArgs =
        process.platform === 'linux' && runningAsRoot ? ['--no-sandbox', '--disable-setuid-sandbox'] : []
    const ignoreCertificateErrors = Boolean(proxy && config.proxy?.ignoreCertificateErrors)
    if (ignoreCertificateErrors) {
        log(
            'WARN',
            'proxy.ignoreCertificateErrors=true is enabled: TLS certificate verification is disabled for this login context (MITM risk).'
        )
    }
    const globalTimeout = resolveGlobalTimeoutMs(config.globalTimeout)

    const channel = config.browserChannel ?? 'chromium'
    const useRealEdge = channel === 'msedge' && process.platform !== 'linux'
    const useRealChrome = channel === 'chrome' && process.platform !== 'linux'
    const useNativeFingerprint = (useRealEdge || useRealChrome) && !isMobile

    const browser = await chromium.launch({
        headless: false,
        ...(useRealChrome ? { channel: 'chrome' } : {}),
        ...(useRealEdge ? { channel: 'msedge' } : {}),
        ...(proxy ? { proxy } : {}),
        args: [...BROWSER_ARGS, ...sandboxArgs]
    })

    let interrupted = false
    const stop = async signal => {
        if (interrupted) return
        interrupted = true
        log('WARN', `${signal} received; closing without saving an incomplete login`)
        await browser.close().catch(() => {})
    }
    const onSigInt = () => void stop('SIGINT')
    const onSigTerm = () => void stop('SIGTERM')
    process.once('SIGINT', onSigInt)
    process.once('SIGTERM', onSigTerm)

    try {
        let context
        if (useNativeFingerprint) {
            context = await browser.newContext({
                permissions: [],
                ignoreHTTPSErrors: ignoreCertificateErrors,
                locale: locale.locale,
                viewport: { width: 1920, height: 1080 },
                ...(stored.storageState ? { storageState: stored.storageState } : {})
            })
        } else {
            const injected = await newInjectedContext(browser, {
                fingerprint,
                newContextOptions: {
                    permissions: [],
                    ignoreHTTPSErrors: ignoreCertificateErrors,
                    ...(stored.storageState ? { storageState: stored.storageState } : {}),
                    ...(isMobile
                        ? {
                              isMobile: true,
                              hasTouch: true,
                              deviceScaleFactor: screen.devicePixelRatio,
                              viewport: { width: screen.width, height: screen.height },
                              screen: { width: screen.width, height: screen.height }
                          }
                        : {})
                }
            })
            context = injected
        }
        context.setDefaultTimeout(globalTimeout)

        if (proxy) {
            await context.addInitScript(() => {
                delete window.RTCPeerConnection
                delete window.webkitRTCPeerConnection
                delete window.RTCDataChannel
            })
        }

        const page = await context.newPage()
        await page.goto(REWARDS_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: globalTimeout }).catch(error => {
            log('WARN', `Initial Rewards navigation did not finish cleanly: ${error.message}`)
        })

        log('INFO', 'Complete the Microsoft sign-in manually in the browser window')
        await waitForStableRewardsPage(page, browser)
        if (interrupted) throw new Error('Manual login was interrupted')

        const storageState = await context.storageState()
        if (!storageState.cookies.length) {
            throw new Error('Rewards page was detected, but the browser had no cookies to save')
        }

        saveManualSession(
            dbPath,
            account.email,
            platform,
            storageState,
            fingerprint,
            savesFingerprint && !useNativeFingerprint
        )
        log(
            'SUCCESS',
            `Saved ${platform} session for ${account.email} | cookies=${storageState.cookies.length} | origins=${storageState.origins.length}`
        )
    } finally {
        process.removeListener('SIGINT', onSigInt)
        process.removeListener('SIGTERM', onSigTerm)
        await browser.close().catch(() => {})
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2), { boolean: ['fresh', 'help', 'h'] })
    if (args.help || args.h) {
        printHelp()
        return
    }

    const unknownOptions = findUnknownOptions(args, ['email', 'platform', 'fresh', 'help', 'h'])
    if (unknownOptions.length) {
        failUsage(
            `Unknown option${unknownOptions.length === 1 ? '' : 's'}: ${unknownOptions.map(v => `--${v}`).join(', ')}`
        )
    }

    let email
    let platforms
    try {
        email = resolveEmailArgument(args)
        platforms = parsePlatforms(args.platform)
    } catch (error) {
        failUsage(error?.message ?? String(error))
    }

    if (args.fresh !== undefined && args.fresh !== true) {
        failUsage('--fresh is a switch and does not accept a value.')
    }

    const accounts = loadAccountsFromEnv(projectRoot)
    const fresh = args.fresh === true
    const { data: fileConfig } = loadConfig(projectRoot)
    const { config, applied: appliedConfigOverrides } = applyManualConfigEnvOverrides(fileConfig)
    const account = findAccountByEmail(accounts, email)
    if (!account) {
        throw new Error(`No ACCOUNT_N_* block found in .env for ${email}`)
    }

    const { dbPath } = getSessionDbPath(projectRoot, config.sessionPath)

    log('INFO', `Configuration loaded from config.json | CONFIG_* overrides=${appliedConfigOverrides.length}`)
    if (config.headless) {
        log('INFO', 'config.headless=true is overridden because manual login requires a visible browser')
    }
    if (config.experimental?.blockMedia) {
        log('INFO', 'experimental.blockMedia=true is deferred so authentication images and media remain available')
    }

    for (const platform of platforms) {
        await runPlatform({ account, config, dbPath, platform, fresh })
    }

    log('SUCCESS', `Manual login completed for ${account.email}`)
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
    main().catch(error => {
        log('ERROR', `manualLogin failed: ${error?.message ?? error}`)
        process.exitCode = 1
    })
}
