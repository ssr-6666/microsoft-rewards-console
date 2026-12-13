import fs from 'fs/promises'
import path from 'path'
import { createHash } from 'crypto'
import type { Page } from 'patchright'
import { formatLocalTimestamp } from '../logging/Logger'
import { getProjectRoot } from './Load'
import { isBrowserClosedError } from './Utils'

interface UnknownPageDiagnosticOptions {
    platform: 'mobile' | 'desktop'
}

export interface ErrorDiagnosticOptions {
    cooldownMs?: number
    baseDir?: string
}

const ERROR_DIAGNOSTIC_COOLDOWN_MS = 15_000
let lastErrorDiagnosticAt = 0
let errorDiagnosticInFlight = false

export function resetErrorDiagnosticThrottle(): void {
    lastErrorDiagnosticAt = 0
    errorDiagnosticInFlight = false
}

function safePathSegment(value: string, fallback: string): string {
    const sanitized = value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80)

    return sanitized || fallback
}

function unknownPageOutputDir(rawUrl: string, capturedAt: string, platform: string): string {
    let hostname = 'unknown-host'
    let pathname = 'root'

    try {
        const url = new URL(rawUrl)
        hostname = safePathSegment(url.hostname, hostname)
        pathname = safePathSegment(url.pathname, pathname)
    } catch {
        pathname = safePathSegment(rawUrl, 'unknown-page')
    }

    const urlHash = createHash('sha256').update(rawUrl).digest('hex').slice(0, 12)
    const urlFolder = `${pathname}-${urlHash}`
    const captureFolder = `${capturedAt.replace(/[:.]/g, '-')}-${platform}`

    return path.join(getProjectRoot(), 'diagnostics', 'unknown-login-pages', hostname, urlFolder, captureFolder)
}

export async function errorDiagnostic(page: Page, error: Error, options?: ErrorDiagnosticOptions): Promise<boolean> {
    if (!page || page.isClosed()) {
        return false
    }

    const cooldownMs = options?.cooldownMs ?? ERROR_DIAGNOSTIC_COOLDOWN_MS
    const now = Date.now()
    if (errorDiagnosticInFlight) {
        return false
    }
    if (cooldownMs > 0 && lastErrorDiagnosticAt > 0 && now - lastErrorDiagnosticAt < cooldownMs) {
        return false
    }

    errorDiagnosticInFlight = true
    lastErrorDiagnosticAt = now

    try {
        const timestamp = formatLocalTimestamp(new Date(now), true).replace(/[:. ]/g, '-')
        const folderName = `error-${timestamp}`
        const diagnosticsRoot = options?.baseDir ?? path.join(getProjectRoot(), 'diagnostics')
        const outputDir = path.join(diagnosticsRoot, folderName)

        const errorLog = `
Name: ${error.name}
Message: ${error.message}
Timestamp: ${formatLocalTimestamp(new Date(now), true)}
---------------------------------------------------
Stack Trace:
${error.stack || 'No stack trace available'}
        `.trim()

        const [htmlResult, screenshotResult] = await Promise.allSettled([
            page.content(),
            page.screenshot({ fullPage: true, type: 'png' })
        ])

        if (htmlResult.status === 'rejected' && screenshotResult.status === 'rejected') {
            if (
                page.isClosed() ||
                isBrowserClosedError(htmlResult.reason) ||
                isBrowserClosedError(screenshotResult.reason)
            ) {
                return false
            }
            throw htmlResult.reason
        }

        await fs.mkdir(outputDir, { recursive: true })

        const writes: Promise<void>[] = [fs.writeFile(path.join(outputDir, 'error.txt'), errorLog)]
        if (htmlResult.status === 'fulfilled') {
            writes.push(fs.writeFile(path.join(outputDir, 'dump.html'), htmlResult.value))
        }
        if (screenshotResult.status === 'fulfilled') {
            writes.push(fs.writeFile(path.join(outputDir, 'screenshot.png'), screenshotResult.value))
        }

        await Promise.all(writes)
        console.log(`Diagnostics saved to: ${outputDir}`)
        return true
    } catch (err) {
        if (!page.isClosed() && !isBrowserClosedError(err)) {
            console.error('Unable to create error diagnostics:', err)
        }
        return false
    } finally {
        errorDiagnosticInFlight = false
    }
}

export async function unknownPageDiagnostic(
    page: Page,
    { platform }: UnknownPageDiagnosticOptions
): Promise<string | null> {
    if (!page || page.isClosed()) return null

    const capturedAt = new Date().toISOString()
    const rawUrl = page.url()
    const outputDir = unknownPageOutputDir(rawUrl, capturedAt, platform)

    try {
        await fs.mkdir(outputDir, { recursive: true })

        const [htmlResult, screenshotResult] = await Promise.allSettled([
            page.content(),
            page.screenshot({ fullPage: true, type: 'png' })
        ])

        const metadata = {
            url: rawUrl,
            capturedAt,
            platform,
            htmlCaptured: htmlResult.status === 'fulfilled',
            screenshotCaptured: screenshotResult.status === 'fulfilled',
            errors: [
                htmlResult.status === 'rejected'
                    ? `HTML: ${htmlResult.reason instanceof Error ? htmlResult.reason.message : String(htmlResult.reason)}`
                    : null,
                screenshotResult.status === 'rejected'
                    ? `Screenshot: ${screenshotResult.reason instanceof Error ? screenshotResult.reason.message : String(screenshotResult.reason)}`
                    : null
            ].filter((error): error is string => error !== null)
        }

        const writes: Promise<void>[] = [
            fs.writeFile(path.join(outputDir, 'metadata.json'), JSON.stringify(metadata, null, 2))
        ]

        if (htmlResult.status === 'fulfilled') {
            writes.push(fs.writeFile(path.join(outputDir, 'page.html'), htmlResult.value))
        }
        if (screenshotResult.status === 'fulfilled') {
            writes.push(fs.writeFile(path.join(outputDir, 'screenshot.png'), screenshotResult.value))
        }

        await Promise.all(writes)
        console.log(`Unknown login page diagnostics saved to: ${outputDir}`)
        return outputDir
    } catch (error) {
        console.error('Unable to create unknown login page diagnostics:', error)
        return null
    }
}
