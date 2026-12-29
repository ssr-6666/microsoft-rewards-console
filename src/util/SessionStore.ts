import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

import type { BrowserContext } from 'patchright'
import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>

export const NON_ESSENTIAL_PRUNE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_NON_ESSENTIAL_COOKIES = 150
export const MAX_NON_ESSENTIAL_ORIGINS = 25

const ESSENTIAL_SESSION_ROOT_DOMAINS = [
    'bing.com',
    'bing.net',
    'bingapis.com',
    'microsoft.com',
    'microsoftonline.com',
    'microsoftonline-p.com',
    'microsoftazuread-sso.com',
    'live.com',
    'live.net',
    'msn.com',
    'msn.cn',
    'windows.net',
    'windows.com',
    'msauth.net',
    'msftauth.net',
    'msauthimages.net',
    'msftauthimages.net',
    'msidentity.com',
    'msedge.net',
    'office.com',
    'office.net',
    'office365.com',
    'outlook.com',
    'hotmail.com',
    'onedrive.com',
    'xbox.com',
    'xboxlive.com',
    'skype.com',
    'clarity.ms',
    'sfx.ms',
    'msecnd.net',
    'aka.ms'
] as const

export interface LoadedSession {
    storageState: StorageState | null
    fingerprint: BrowserFingerprintWithHeaders | null
    updatedAt: number
    expiredCookiesRemoved: number
    nonEssentialCookiesRemoved: number
    nonEssentialOriginsRemoved: number
}

export interface PruneSessionOptions {
    force?: boolean
    now?: number
    intervalMs?: number
    maxNonEssentialCookies?: number
    maxNonEssentialOrigins?: number
}

interface SessionRow {
    storage_state: string | null
    fingerprint: string | null
    updated_at: number
    pruned_at: number | null
}

let db: DatabaseSync | null = null
let activeDbPath: string | null = null

function platformOf(isMobile: boolean): 'mobile' | 'desktop' {
    return isMobile ? 'mobile' : 'desktop'
}

export function isEssentialSessionDomain(rawDomain: string): boolean {
    const domain = rawDomain.trim().replace(/^\.+/, '').toLowerCase()
    if (!domain) return false
    return ESSENTIAL_SESSION_ROOT_DOMAINS.some(root => domain === root || domain.endsWith(`.${root}`))
}

export function isEssentialSessionOrigin(rawOrigin: string): boolean {
    try {
        const hostname = new URL(rawOrigin).hostname
        return isEssentialSessionDomain(hostname)
    } catch {
        return false
    }
}

function removeExpiredCookies(
    storageState: StorageState,
    nowMs: number
): {
    storageState: StorageState
    expiredCookiesRemoved: number
} {
    const nowSec = nowMs / 1000
    const cookies = storageState.cookies.filter(
        cookie => cookie.expires === -1 || !Number.isFinite(cookie.expires) || cookie.expires > nowSec
    )
    const expiredCookiesRemoved = storageState.cookies.length - cookies.length

    return {
        storageState: expiredCookiesRemoved ? { ...storageState, cookies } : storageState,
        expiredCookiesRemoved
    }
}

export function sanitizeStorageState(
    storageState: StorageState,
    prunedAt: number | null,
    options?: PruneSessionOptions
): {
    storageState: StorageState
    expiredCookiesRemoved: number
    nonEssentialCookiesRemoved: number
    nonEssentialOriginsRemoved: number
    nextPrunedAt: number
    changed: boolean
    prunedAtChanged: boolean
} {
    const now = options?.now ?? Date.now()
    const intervalMs = options?.intervalMs ?? NON_ESSENTIAL_PRUNE_INTERVAL_MS
    const maxCookies = options?.maxNonEssentialCookies ?? MAX_NON_ESSENTIAL_COOKIES
    const maxOrigins = options?.maxNonEssentialOrigins ?? MAX_NON_ESSENTIAL_ORIGINS

    const { storageState: afterExpired, expiredCookiesRemoved } = removeExpiredCookies(storageState, now)

    const nonEssentialCookies = afterExpired.cookies.filter(c => !isEssentialSessionDomain(c.domain)).length
    const nonEssentialOrigins = afterExpired.origins.filter(o => !isEssentialSessionOrigin(o.origin)).length
    const hasNonEssential = nonEssentialCookies > 0 || nonEssentialOrigins > 0
    const hasValidPrunedAt = prunedAt !== null && Number.isFinite(prunedAt)
    const intervalDue = hasValidPrunedAt && now - prunedAt >= intervalMs
    const exceededLimits = nonEssentialCookies > maxCookies || nonEssentialOrigins > maxOrigins
    const shouldPruneNonEssential = hasNonEssential && (Boolean(options?.force) || intervalDue || exceededLimits)

    let finalState = afterExpired
    let nonEssentialCookiesRemoved = 0
    let nonEssentialOriginsRemoved = 0
    let nextPrunedAt = hasValidPrunedAt ? prunedAt : now

    if (shouldPruneNonEssential) {
        const keptCookies = afterExpired.cookies.filter(c => isEssentialSessionDomain(c.domain))
        const keptOrigins = afterExpired.origins.filter(o => isEssentialSessionOrigin(o.origin))
        nonEssentialCookiesRemoved = afterExpired.cookies.length - keptCookies.length
        nonEssentialOriginsRemoved = afterExpired.origins.length - keptOrigins.length
        finalState = {
            ...afterExpired,
            cookies: keptCookies,
            origins: keptOrigins
        }
        nextPrunedAt = now
    }

    const changed = expiredCookiesRemoved > 0 || nonEssentialCookiesRemoved > 0 || nonEssentialOriginsRemoved > 0
    const prunedAtChanged = !hasValidPrunedAt || nextPrunedAt !== prunedAt

    return {
        storageState: finalState,
        expiredCookiesRemoved,
        nonEssentialCookiesRemoved,
        nonEssentialOriginsRemoved,
        nextPrunedAt,
        changed,
        prunedAtChanged
    }
}

function resolveSessionDir(sessionPath: string): string {
    const cwd = process.cwd()
    let root = cwd
    if (!fs.existsSync(path.join(cwd, 'package.json'))) {
        let dir = __dirname
        while (dir !== path.parse(dir).root) {
            if (fs.existsSync(path.join(dir, 'package.json'))) {
                root = dir
                break
            }
            dir = path.dirname(dir)
        }
    }
    const candidates = [
        path.resolve(root, sessionPath),
        path.resolve(root, 'dist', sessionPath),
        path.resolve(root, 'src', sessionPath),
        path.resolve(cwd, sessionPath)
    ]
    const existingDir = candidates.find(candidate => fs.existsSync(path.join(candidate, 'sessions.db')))
    return existingDir ?? candidates[0]!
}

function getDb(sessionPath: string): DatabaseSync {
    const dir = resolveSessionDir(sessionPath)
    const dbPath = path.join(dir, 'sessions.db')

    if (db && activeDbPath === dbPath) return db
    if (db) closeSessionStore()

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
        fs.chmodSync(dir, 0o700)
    } catch {}

    db = new DatabaseSync(dbPath)
    activeDbPath = dbPath
    try {
        fs.chmodSync(dbPath, 0o600)
    } catch {}

    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
            email         TEXT NOT NULL COLLATE NOCASE,
            platform      TEXT NOT NULL,
            storage_state TEXT,
            fingerprint   TEXT,
            updated_at    INTEGER NOT NULL,
            pruned_at     INTEGER,
            PRIMARY KEY (email, platform)
        )
    `)
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name?: string }>
    if (!columns.some(col => col.name === 'pruned_at')) {
        db.exec('ALTER TABLE sessions ADD COLUMN pruned_at INTEGER')
    }
    db.exec(`
        CREATE TABLE IF NOT EXISTS account_metadata (
            email           TEXT PRIMARY KEY COLLATE NOCASE,
            resolved_region TEXT,
            updated_at      INTEGER NOT NULL
        )
    `)

    return db
}

function parseJsonSafe<T>(raw: string | null): T | null {
    if (!raw) return null
    try {
        return JSON.parse(raw) as T
    } catch {
        return null
    }
}

function parseStorageStateSafe(raw: string | null): StorageState | null {
    const parsed = parseJsonSafe<StorageState>(raw)
    if (!parsed || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) {
        return null
    }
    return parsed
}

function resolveExistingSessionEmail(database: DatabaseSync, email: string, platform: 'mobile' | 'desktop'): string {
    const existing = database
        .prepare(
            'SELECT email FROM sessions WHERE LOWER(email) = LOWER(?) AND platform = ? ORDER BY updated_at DESC LIMIT 1'
        )
        .get(email, platform) as { email?: string } | undefined
    return existing?.email || email
}

export function loadSession(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    maxAgeMs?: number,
    pruneOptions?: PruneSessionOptions
): LoadedSession | null {
    const database = getDb(sessionPath)
    const platform = platformOf(isMobile)
    const row = database
        .prepare(
            'SELECT email, storage_state, fingerprint, updated_at, pruned_at FROM sessions WHERE LOWER(email) = LOWER(?) AND platform = ? ORDER BY updated_at DESC LIMIT 1'
        )
        .get(email, platform) as (SessionRow & { email?: string }) | undefined

    if (!row) return null

    const now = pruneOptions?.now ?? Date.now()
    if (maxAgeMs && now - row.updated_at > maxAgeMs) {
        return null
    }

    const storedState = parseStorageStateSafe(row.storage_state)
    const sanitized = storedState
        ? sanitizeStorageState(storedState, row.pruned_at ?? null, { ...pruneOptions, now })
        : {
              storageState: null,
              expiredCookiesRemoved: 0,
              nonEssentialCookiesRemoved: 0,
              nonEssentialOriginsRemoved: 0,
              nextPrunedAt: row.pruned_at ?? now,
              changed: false,
              prunedAtChanged: false
          }

    if (storedState && (sanitized.changed || sanitized.prunedAtChanged)) {
        try {
            database
                .prepare(
                    'UPDATE sessions SET storage_state = ?, pruned_at = ? WHERE email = ? AND platform = ? AND updated_at = ?'
                )
                .run(
                    JSON.stringify(sanitized.storageState),
                    sanitized.nextPrunedAt,
                    row.email ?? email,
                    platform,
                    row.updated_at
                )
        } catch {}
    }

    return {
        storageState: sanitized.storageState,
        fingerprint: parseJsonSafe<BrowserFingerprintWithHeaders>(row.fingerprint),
        updatedAt: row.updated_at,
        expiredCookiesRemoved: sanitized.expiredCookiesRemoved,
        nonEssentialCookiesRemoved: sanitized.nonEssentialCookiesRemoved,
        nonEssentialOriginsRemoved: sanitized.nonEssentialOriginsRemoved
    }
}

export function saveStorageState(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    storageState: StorageState,
    pruneOptions?: PruneSessionOptions
): void {
    const database = getDb(sessionPath)
    const platform = platformOf(isMobile)

    database.exec('BEGIN IMMEDIATE')
    try {
        const targetEmail = resolveExistingSessionEmail(database, email, platform)
        const existing = database
            .prepare(
                'SELECT pruned_at FROM sessions WHERE LOWER(email) = LOWER(?) AND platform = ? ORDER BY updated_at DESC LIMIT 1'
            )
            .get(targetEmail, platform) as { pruned_at?: number | null } | undefined

        const now = pruneOptions?.now ?? Date.now()
        const sanitized = sanitizeStorageState(storageState, existing?.pruned_at ?? null, { ...pruneOptions, now })

        database
            .prepare(
                `INSERT INTO sessions (email, platform, storage_state, updated_at, pruned_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(email, platform)
                 DO UPDATE SET storage_state = excluded.storage_state, updated_at = excluded.updated_at, pruned_at = excluded.pruned_at`
            )
            .run(targetEmail, platform, JSON.stringify(sanitized.storageState), now, sanitized.nextPrunedAt)
        database.exec('COMMIT')
    } catch (error) {
        try {
            database.exec('ROLLBACK')
        } catch {}
        throw error
    }
}

export function pruneAllStoredSessions(
    sessionPath: string,
    options?: PruneSessionOptions
): {
    sessionsScanned: number
    sessionsUpdated: number
    expiredCookiesRemoved: number
    nonEssentialCookiesRemoved: number
    nonEssentialOriginsRemoved: number
} {
    const database = getDb(sessionPath)
    let sessionsScanned: number
    let sessionsUpdated = 0
    let expiredCookiesRemoved = 0
    let nonEssentialCookiesRemoved = 0
    let nonEssentialOriginsRemoved = 0

    database.exec('BEGIN IMMEDIATE')
    try {
        const rows = database
            .prepare('SELECT email, platform, storage_state, pruned_at, updated_at FROM sessions')
            .all() as Array<{
            email: string
            platform: string
            storage_state: string | null
            pruned_at: number | null
            updated_at: number
        }>
        sessionsScanned = rows.length

        const updateStmt = database.prepare(
            'UPDATE sessions SET storage_state = ?, pruned_at = ? WHERE email = ? AND platform = ? AND updated_at = ?'
        )

        for (const row of rows) {
            const storedState = parseStorageStateSafe(row.storage_state)
            if (!storedState) continue

            const sanitized = sanitizeStorageState(storedState, row.pruned_at ?? null, options)
            if (sanitized.changed || sanitized.prunedAtChanged) {
                updateStmt.run(
                    JSON.stringify(sanitized.storageState),
                    sanitized.nextPrunedAt,
                    row.email,
                    row.platform,
                    row.updated_at
                )
                if (sanitized.changed) sessionsUpdated++
                expiredCookiesRemoved += sanitized.expiredCookiesRemoved
                nonEssentialCookiesRemoved += sanitized.nonEssentialCookiesRemoved
                nonEssentialOriginsRemoved += sanitized.nonEssentialOriginsRemoved
            }
        }
        database.exec('COMMIT')
    } catch (error) {
        try {
            database.exec('ROLLBACK')
        } catch {}
        throw error
    }

    return {
        sessionsScanned,
        sessionsUpdated,
        expiredCookiesRemoved,
        nonEssentialCookiesRemoved,
        nonEssentialOriginsRemoved
    }
}

export function saveFingerprint(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    fingerprint: BrowserFingerprintWithHeaders
): void {
    const database = getDb(sessionPath)
    const platform = platformOf(isMobile)
    const targetEmail = resolveExistingSessionEmail(database, email, platform)

    database
        .prepare(
            `INSERT INTO sessions (email, platform, fingerprint, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(email, platform)
             DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`
        )
        .run(targetEmail, platform, JSON.stringify(fingerprint), Date.now())
}

export function loadResolvedRegion(sessionPath: string, email: string): string | undefined {
    const row = getDb(sessionPath)
        .prepare('SELECT resolved_region FROM account_metadata WHERE LOWER(email) = LOWER(?)')
        .get(email) as { resolved_region?: string | null } | undefined

    return row?.resolved_region ?? undefined
}

export function saveResolvedRegion(sessionPath: string, email: string, region: string): void {
    if (!/^[A-Z]{2}$/.test(region)) {
        throw new Error(`Invalid resolved account region: ${region}`)
    }

    const database = getDb(sessionPath)
    const existing = database
        .prepare('SELECT email FROM account_metadata WHERE LOWER(email) = LOWER(?)')
        .get(email) as { email?: string } | undefined
    const targetEmail = existing?.email || email

    database
        .prepare(
            `INSERT INTO account_metadata (email, resolved_region, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(email)
             DO UPDATE SET resolved_region = excluded.resolved_region, updated_at = excluded.updated_at`
        )
        .run(targetEmail, region, Date.now())
}

export function closeSessionStore(): void {
    if (!db) return
    try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        db.close()
    } catch {}
    db = null
    activeDbPath = null
}
