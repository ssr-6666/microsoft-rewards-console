import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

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
]

export function isEssentialSessionDomain(rawDomain) {
    const domain = String(rawDomain || '')
        .trim()
        .replace(/^\.+/, '')
        .toLowerCase()
    if (!domain) return false
    return ESSENTIAL_SESSION_ROOT_DOMAINS.some(root => domain === root || domain.endsWith(`.${root}`))
}

export function isEssentialSessionOrigin(rawOrigin) {
    try {
        return isEssentialSessionDomain(new URL(String(rawOrigin || '')).hostname)
    } catch {
        return false
    }
}

function isInsideProjectRoot(rootResolved, targetPath) {
    const resolved = path.resolve(targetPath)
    const relative = path.relative(rootResolved, resolved)
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function resolveSessionDb(projectRoot, sessionPath) {
    const rootResolved = path.resolve(projectRoot)
    const rel = String(sessionPath ?? '').trim()
    if (!rel || rel.includes('\0') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || /^[\\/]/.test(rel)) {
        throw Object.assign(new Error('无效的 sessionPath 路径（仅允许项目内相对路径）'), { code: 'BAD_REQUEST' })
    }
    if (rel.split(/[\\/]+/).some(segment => segment === '..')) {
        throw Object.assign(new Error('无效的 sessionPath 路径（禁止使用 .. 越界目录）'), { code: 'BAD_REQUEST' })
    }

    const candidates = [
        path.join(rootResolved, rel, 'sessions.db'),
        path.join(rootResolved, 'dist', rel, 'sessions.db'),
        path.join(rootResolved, 'src', rel, 'sessions.db'),
        path.resolve(process.cwd(), rel, 'sessions.db')
    ].filter(candidate => isInsideProjectRoot(rootResolved, candidate))

    if (!candidates.length) {
        throw Object.assign(new Error('sessionPath 解析结果超出项目根目录范围'), { code: 'BAD_REQUEST' })
    }

    const dbPath = candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0]
    return { dbPath, exists: fs.existsSync(dbPath) }
}

function openDatabase(dbPath, readOnly) {
    const db = new DatabaseSync(dbPath, { readOnly })
    db.exec('PRAGMA busy_timeout = 5000')
    return db
}

function closeDatabase(db) {
    try {
        db.close()
    } catch {}
}

function cookieCount(storageState) {
    if (!storageState) return 0
    try {
        const parsed = JSON.parse(storageState)
        return Array.isArray(parsed?.cookies) ? parsed.cookies.length : 0
    } catch {
        return null
    }
}

function toSession(row) {
    const updatedAt = Number(row.updated_at)
    const updatedDate = new Date(updatedAt)
    return {
        email: row.email,
        platform: row.platform,
        updatedAt:
            Number.isFinite(updatedAt) && !Number.isNaN(updatedDate.getTime()) ? updatedDate.toISOString() : null,
        hasStorageState: Boolean(row.storage_state),
        hasFingerprint: Boolean(row.fingerprint),
        cookieCount: cookieCount(row.storage_state)
    }
}

function isNoSuchTableError(error) {
    return /no such table/i.test(String(error?.message ?? error ?? ''))
}

export function listStoredSessions(projectRoot, sessionPath) {
    const { dbPath, exists } = resolveSessionDb(projectRoot, sessionPath)
    if (!exists) {
        return { databaseExists: false, sessions: [], count: 0, accounts: 0 }
    }

    const db = openDatabase(dbPath, true)
    try {
        const rows = db
            .prepare(
                `SELECT email, platform, storage_state, fingerprint, updated_at
                 FROM sessions
                 ORDER BY LOWER(email), platform`
            )
            .all()
        return {
            databaseExists: true,
            sessions: rows.map(toSession),
            count: rows.length,
            accounts: new Set(rows.map(row => row.email.toLowerCase())).size
        }
    } catch (error) {
        if (isNoSuchTableError(error)) {
            return { databaseExists: true, sessions: [], count: 0, accounts: 0 }
        }
        throw error
    } finally {
        closeDatabase(db)
    }
}

export function deleteStoredSessions(projectRoot, sessionPath, email) {
    const { dbPath, exists } = resolveSessionDb(projectRoot, sessionPath)
    if (!exists) return { found: false, removed: 0, email, platforms: [] }

    const db = openDatabase(dbPath, false)
    try {
        let matches
        try {
            matches = db
                .prepare('SELECT email, platform FROM sessions WHERE LOWER(email) = LOWER(?) ORDER BY platform')
                .all(email)
        } catch (error) {
            if (isNoSuchTableError(error)) return { found: false, removed: 0, email, platforms: [] }
            throw error
        }

        if (!matches.length) return { found: false, removed: 0, email, platforms: [] }

        const result = db.prepare('DELETE FROM sessions WHERE LOWER(email) = LOWER(?)').run(email)
        try {
            db.prepare('DELETE FROM account_metadata WHERE LOWER(email) = LOWER(?)').run(email)
        } catch {}
        try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        } catch {}

        return {
            found: true,
            removed: Number(result.changes ?? 0),
            email: matches[0].email,
            platforms: [...new Set(matches.map(row => row.platform))]
        }
    } finally {
        closeDatabase(db)
    }
}

export function pruneStoredSessions(projectRoot, sessionPath, options = {}) {
    const { dbPath, exists } = resolveSessionDb(projectRoot, sessionPath)
    if (!exists) {
        return {
            databaseExists: false,
            sessionsScanned: 0,
            sessionsUpdated: 0,
            expiredCookiesRemoved: 0,
            nonEssentialCookiesRemoved: 0,
            nonEssentialOriginsRemoved: 0
        }
    }

    const now = options.now ?? Date.now()
    const nowSec = now / 1000
    const intervalMs = options.intervalMs ?? NON_ESSENTIAL_PRUNE_INTERVAL_MS
    const maxCookies = options.maxNonEssentialCookies ?? MAX_NON_ESSENTIAL_COOKIES
    const maxOrigins = options.maxNonEssentialOrigins ?? MAX_NON_ESSENTIAL_ORIGINS
    const force = Boolean(options.force)

    const db = openDatabase(dbPath, false)
    try {
        let sessionsScanned = 0
        let sessionsUpdated = 0
        let expiredCookiesRemoved = 0
        let nonEssentialCookiesRemoved = 0
        let nonEssentialOriginsRemoved = 0
        let anyWrite = false

        db.exec('BEGIN IMMEDIATE')
        try {
            const columns = db.prepare('PRAGMA table_info(sessions)').all()
            if (!columns.length) {
                db.exec('ROLLBACK')
                return {
                    databaseExists: true,
                    sessionsScanned: 0,
                    sessionsUpdated: 0,
                    expiredCookiesRemoved: 0,
                    nonEssentialCookiesRemoved: 0,
                    nonEssentialOriginsRemoved: 0
                }
            }
            if (!columns.some(col => col.name === 'pruned_at')) {
                db.exec('ALTER TABLE sessions ADD COLUMN pruned_at INTEGER')
            }

            const rows = db.prepare('SELECT email, platform, storage_state, pruned_at, updated_at FROM sessions').all()
            sessionsScanned = rows.length
            const updateStmt = db.prepare(
                'UPDATE sessions SET storage_state = ?, pruned_at = ? WHERE email = ? AND platform = ? AND updated_at = ?'
            )

            for (const row of rows) {
                if (!row.storage_state) continue
                let parsed
                try {
                    parsed = JSON.parse(row.storage_state)
                } catch {
                    continue
                }
                if (!parsed || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) continue

                const unexpiredCookies = parsed.cookies.filter(
                    c => c.expires === -1 || !Number.isFinite(c.expires) || c.expires > nowSec
                )
                const expRemoved = parsed.cookies.length - unexpiredCookies.length

                const nonEssentialCookies = unexpiredCookies.filter(c => !isEssentialSessionDomain(c.domain)).length
                const nonEssentialOrigins = parsed.origins.filter(o => !isEssentialSessionOrigin(o.origin)).length
                const hasNonEssential = nonEssentialCookies > 0 || nonEssentialOrigins > 0
                const hasValidPrunedAt = row.pruned_at !== null && Number.isFinite(Number(row.pruned_at))
                const prevPrunedAt = hasValidPrunedAt ? Number(row.pruned_at) : null
                const intervalDue = prevPrunedAt !== null && now - prevPrunedAt >= intervalMs
                const exceededLimits = nonEssentialCookies > maxCookies || nonEssentialOrigins > maxOrigins
                const shouldPruneNonEssential = hasNonEssential && (force || intervalDue || exceededLimits)

                let finalCookies = unexpiredCookies
                let finalOrigins = parsed.origins
                let neCookiesRemoved = 0
                let neOriginsRemoved = 0
                let nextPrunedAt = prevPrunedAt !== null ? prevPrunedAt : now

                if (shouldPruneNonEssential) {
                    finalCookies = unexpiredCookies.filter(c => isEssentialSessionDomain(c.domain))
                    finalOrigins = parsed.origins.filter(o => isEssentialSessionOrigin(o.origin))
                    neCookiesRemoved = unexpiredCookies.length - finalCookies.length
                    neOriginsRemoved = parsed.origins.length - finalOrigins.length
                    nextPrunedAt = now
                }

                const changed = expRemoved > 0 || neCookiesRemoved > 0 || neOriginsRemoved > 0
                const prunedAtChanged = prevPrunedAt === null || nextPrunedAt !== prevPrunedAt

                if (changed || prunedAtChanged) {
                    updateStmt.run(
                        JSON.stringify({ ...parsed, cookies: finalCookies, origins: finalOrigins }),
                        nextPrunedAt,
                        row.email,
                        row.platform,
                        row.updated_at
                    )
                    anyWrite = true
                    if (changed) sessionsUpdated++
                    expiredCookiesRemoved += expRemoved
                    nonEssentialCookiesRemoved += neCookiesRemoved
                    nonEssentialOriginsRemoved += neOriginsRemoved
                }
            }

            db.exec('COMMIT')
        } catch (error) {
            try {
                db.exec('ROLLBACK')
            } catch {}
            if (isNoSuchTableError(error)) {
                return {
                    databaseExists: true,
                    sessionsScanned: 0,
                    sessionsUpdated: 0,
                    expiredCookiesRemoved: 0,
                    nonEssentialCookiesRemoved: 0,
                    nonEssentialOriginsRemoved: 0
                }
            }
            throw error
        }

        if (anyWrite) {
            try {
                db.exec('PRAGMA wal_checkpoint(PASSIVE)')
            } catch {}
        }

        return {
            databaseExists: true,
            sessionsScanned,
            sessionsUpdated,
            expiredCookiesRemoved,
            nonEssentialCookiesRemoved,
            nonEssentialOriginsRemoved
        }
    } finally {
        closeDatabase(db)
    }
}
