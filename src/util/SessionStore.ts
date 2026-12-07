import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

import type { BrowserContext } from 'patchright'
import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>

export interface LoadedSession {
    storageState: StorageState | null
    fingerprint: BrowserFingerprintWithHeaders | null
    updatedAt: number
    expiredCookiesRemoved: number
}

interface SessionRow {
    storage_state: string | null
    fingerprint: string | null
    updated_at: number
}

let db: DatabaseSync | null = null

function platformOf(isMobile: boolean): 'mobile' | 'desktop' {
    return isMobile ? 'mobile' : 'desktop'
}

function removeExpiredCookies(storageState: StorageState): {
    storageState: StorageState
    expiredCookiesRemoved: number
} {
    const now = Date.now() / 1000
    const cookies = storageState.cookies.filter(
        cookie => cookie.expires === -1 || !Number.isFinite(cookie.expires) || cookie.expires > now
    )
    const expiredCookiesRemoved = storageState.cookies.length - cookies.length

    return {
        storageState: expiredCookiesRemoved ? { ...storageState, cookies } : storageState,
        expiredCookiesRemoved
    }
}

function getDb(sessionPath: string): DatabaseSync {
    if (db) return db

    const dir = path.resolve(process.cwd(), sessionPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
        fs.chmodSync(dir, 0o700)
    } catch {}

    const dbPath = path.join(dir, 'sessions.db')
    db = new DatabaseSync(dbPath)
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
            PRIMARY KEY (email, platform)
        )
    `)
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
        .prepare('SELECT email FROM sessions WHERE LOWER(email) = LOWER(?) AND platform = ?')
        .get(email, platform) as { email?: string } | undefined
    return existing?.email || email
}

export function loadSession(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    maxAgeMs?: number
): LoadedSession | null {
    const database = getDb(sessionPath)
    const platform = platformOf(isMobile)
    const row = database
        .prepare('SELECT storage_state, fingerprint, updated_at FROM sessions WHERE LOWER(email) = LOWER(?) AND platform = ?')
        .get(email, platform) as SessionRow | undefined

    if (!row) return null

    if (maxAgeMs && Date.now() - row.updated_at > maxAgeMs) {
        return null
    }

    const storedState = parseStorageStateSafe(row.storage_state)
    const sanitized = storedState ? removeExpiredCookies(storedState) : { storageState: null, expiredCookiesRemoved: 0 }

    if (sanitized.expiredCookiesRemoved) {
        try {
            database
                .prepare('UPDATE sessions SET storage_state = ? WHERE LOWER(email) = LOWER(?) AND platform = ?')
                .run(JSON.stringify(sanitized.storageState), email, platform)
        } catch {}
    }

    return {
        storageState: sanitized.storageState,
        fingerprint: parseJsonSafe<BrowserFingerprintWithHeaders>(row.fingerprint),
        updatedAt: row.updated_at,
        expiredCookiesRemoved: sanitized.expiredCookiesRemoved
    }
}

export function saveStorageState(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    storageState: StorageState
): void {
    const sanitized = removeExpiredCookies(storageState).storageState
    const database = getDb(sessionPath)
    const platform = platformOf(isMobile)
    const targetEmail = resolveExistingSessionEmail(database, email, platform)

    database
        .prepare(
            `INSERT INTO sessions (email, platform, storage_state, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(email, platform)
             DO UPDATE SET storage_state = excluded.storage_state, updated_at = excluded.updated_at`
        )
        .run(targetEmail, platform, JSON.stringify(sanitized), Date.now())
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
}
