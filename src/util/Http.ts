import { Impit } from 'impit'
import type { HttpMethod, ImpitResponse, RequestInit as ImpitRequestInit } from 'impit'
import type { AccountProxy } from '../interface/Account'
import { parseBrowserProxyUrl } from './Proxy'

const DEFAULT_TIMEOUT = 20000
const MAX_RETRIES = 3
const RETRY_BASE_DELAY = 1000

export interface HttpRequestConfig {
    url?: string
    method?: string
    headers?: Record<string, unknown>
    params?: Record<string, string> | URLSearchParams
    data?: unknown
    timeout?: number
    responseType?: 'json' | 'text'
    retries?: number
    signal?: AbortSignal
}

export interface HttpClientOptions {
    ignoreTlsErrors?: boolean
}

export interface HttpResponse<T = unknown> {
    data: T
    status: number
    statusText: string
    headers: Record<string, string | string[]>
    config: HttpRequestConfig
}

export function mergeRequestHeaders(
    defaultHeaders: Record<string, unknown>,
    requestHeaders: Record<string, unknown> = {}
): Record<string, unknown> {
    const merged = { ...defaultHeaders }

    for (const [key, value] of Object.entries(requestHeaders)) {
        const existingKey = Object.keys(merged).find(name => name.toLowerCase() === key.toLowerCase())
        if (existingKey) delete merged[existingKey]
        merged[key] = value
    }

    return merged
}

function toInit(config: HttpRequestConfig): { url: string; init: ImpitRequestInit } {
    let url = config.url ?? ''
    if (config.params) {
        const qs =
            config.params instanceof URLSearchParams
                ? config.params.toString()
                : new URLSearchParams(config.params).toString()
        if (qs) url += (url.includes('?') ? '&' : '?') + qs
    }

    const headers: Record<string, string> = {}
    if (config.headers) {
        for (const [key, value] of Object.entries(config.headers)) {
            if (value === undefined || value === null) continue
            headers[key] = Array.isArray(value) ? value.join(', ') : String(value)
        }
    }

    let body: ImpitRequestInit['body']
    const data = config.data
    if (data !== undefined && data !== null) {
        if (
            typeof data === 'string' ||
            data instanceof URLSearchParams ||
            data instanceof Uint8Array ||
            data instanceof ArrayBuffer
        ) {
            body = data
        } else {
            body = JSON.stringify(data)
            if (!Object.keys(headers).some(h => h.toLowerCase() === 'content-type')) {
                headers['Content-Type'] = 'application/json'
            }
        }
    }

    const init: ImpitRequestInit = {
        method: (config.method ?? 'GET').toUpperCase() as HttpMethod,
        headers,
        body,
        timeout: config.timeout ?? DEFAULT_TIMEOUT,
        ...(config.signal ? { signal: config.signal } : {})
    }

    return { url, init }
}

export function redactUrlSecrets(text: string): string {
    return text
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1***:***@')
        .replace(/([?&](?:appkey|token|sendkey|bot|bot_token|access_token|secret|password)=)([^&#\s"']+)/gi, '$1***')
        .replace(/(\/bot)([^/\s?#"']+)(?=\/|$|\?)/gi, '$1***')
        .replace(/(\/api(?:\/v\d+)?\/webhooks\/\d+\/)([^/\s?#"']+)/gi, '$1***')
        .replace(/((?:https?:\/\/)?sctapi\.ft07\.com\/)([^./\s?"']+)(\.send)/gi, '$1***$3')
}

function sanitizeHttpConfigForResponse(config: HttpRequestConfig): HttpRequestConfig {
    const safeHeaders = config.headers ? { ...config.headers } : undefined
    if (safeHeaders) {
        for (const key of Object.keys(safeHeaders)) {
            if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'cookie') {
                safeHeaders[key] = '***'
            }
        }
    }
    return {
        ...config,
        ...(config.url ? { url: redactUrlSecrets(config.url) } : {}),
        ...(safeHeaders ? { headers: safeHeaders } : {})
    }
}

function sanitizeErrorForThrow(error: unknown): Error {
    if (error instanceof Error) {
        const sanitizedMessage = redactUrlSecrets(error.message)
        if (sanitizedMessage !== error.message) {
            try {
                error.message = sanitizedMessage
            } catch {
                const cloned = new Error(sanitizedMessage) as Error & { status?: number; response?: unknown }
                cloned.status = (error as { status?: number }).status
                cloned.response = (error as { response?: unknown }).response
                return cloned
            }
        }
        return error
    }
    return new Error(redactUrlSecrets(String(error)))
}

async function toResponse<T>(res: ImpitResponse, config: HttpRequestConfig): Promise<HttpResponse<T>> {
    const text = await res.text()

    let data: unknown = text
    if (config.responseType !== 'text') {
        try {
            data = JSON.parse(text)
        } catch {
            data = text
        }
    }

    const headers: Record<string, string | string[]> = {}
    res.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
    })

    const withSetCookie = res.headers as Headers & { getSetCookie?: () => string[] }
    const setCookie = typeof withSetCookie.getSetCookie === 'function' ? withSetCookie.getSetCookie() : undefined
    if (setCookie && setCookie.length) headers['set-cookie'] = setCookie

    return {
        data: data as T,
        status: res.status,
        statusText: res.statusText,
        headers,
        config: sanitizeHttpConfigForResponse(config)
    }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true
    if (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message))) return true
    return false
}

function backoff(retry: number, signal?: AbortSignal): Promise<void> {
    const ms = RETRY_BASE_DELAY * 2 ** (retry - 1) + Math.floor(Math.random() * 250)
    if (!signal) {
        return new Promise(resolve => setTimeout(resolve, ms))
    }
    if (signal.aborted) {
        const err = new Error('Request aborted')
        err.name = 'AbortError'
        return Promise.reject(err)
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer)
            const err = new Error('Request aborted')
            err.name = 'AbortError'
            reject(err)
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

async function send<T>(
    instance: Impit,
    url: string,
    init: ImpitRequestInit,
    config: HttpRequestConfig
): Promise<HttpResponse<T>> {
    const configuredRetries = config.retries ?? MAX_RETRIES
    const maxRetries = Number.isFinite(configuredRetries) ? Math.max(0, Math.floor(configuredRetries)) : MAX_RETRIES

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (config.signal?.aborted) {
            const err = new Error('Request aborted')
            err.name = 'AbortError'
            throw err
        }

        let responseStatus: number | undefined

        try {
            const res = await instance.fetch(url, init)
            responseStatus = res.status
            const out = await toResponse<T>(res, config)

            if (out.status >= 200 && out.status < 300) return out

            const error = new Error(
                `Request failed with status code ${out.status} (${redactUrlSecrets(url)})`
            ) as Error & {
                response?: HttpResponse<T>
                status?: number
            }
            error.response = out
            error.status = out.status
            throw error
        } catch (error) {
            if (isAbortError(error, config.signal)) throw sanitizeErrorForThrow(error)

            const status = (error as { status?: number })?.status ?? responseStatus
            const permanentClientError =
                typeof status === 'number' &&
                status >= 400 &&
                status < 500 &&
                status !== 408 &&
                status !== 425 &&
                status !== 429

            if (permanentClientError || attempt >= maxRetries) throw sanitizeErrorForThrow(error)

            await backoff(attempt + 1, config.signal)
        }
    }

    throw new Error('Request failed after maximum retries')
}

class HttpClient {
    private instance: Impit
    private direct?: Impit
    private account: AccountProxy
    private defaultHeaders: Record<string, unknown>
    private ignoreTlsErrors: boolean

    constructor(
        account: AccountProxy,
        defaultHeaders: Record<string, unknown> = {},
        options: HttpClientOptions = {}
    ) {
        this.account = account
        this.defaultHeaders = { ...defaultHeaders }
        this.ignoreTlsErrors = Boolean(options.ignoreTlsErrors)

        const proxyUrl = this.account.url && this.account.proxyHttp ? this.buildProxyUrl(this.account) : undefined

        this.instance = new Impit({
            browser: 'chrome',
            proxyUrl,
            timeout: DEFAULT_TIMEOUT,
            ...(this.ignoreTlsErrors ? { ignoreTlsErrors: true } : {})
        })
    }

    public setDefaultHeaders(headers: Record<string, unknown>): void {
        this.defaultHeaders = mergeRequestHeaders(this.defaultHeaders, headers)
    }

    public async request<T = unknown>(config: HttpRequestConfig, useProxy = true): Promise<HttpResponse<T>> {
        const requestConfig: HttpRequestConfig = {
            ...config,
            headers: mergeRequestHeaders(this.defaultHeaders, config.headers)
        }
        const { url, init } = toInit(requestConfig)

        if (!useProxy) {
            if (!this.direct) this.direct = new Impit({ browser: 'chrome', timeout: DEFAULT_TIMEOUT })
            return send<T>(this.direct, url, init, requestConfig)
        }

        return send<T>(this.instance, url, init, requestConfig)
    }

    private buildProxyUrl(proxyConfig: AccountProxy): string {
        const { url: baseUrl, port, username, password } = proxyConfig

        const urlObj = parseBrowserProxyUrl(baseUrl)
        const protocol = urlObj.protocol.toLowerCase()

        if (username && password) {
            urlObj.username = encodeURIComponent(username)
            urlObj.password = encodeURIComponent(password)
            urlObj.port = port.toString()
            return urlObj.toString()
        }

        return `${protocol}//${urlObj.hostname}:${port}`
    }
}

let sharedInstance: Impit | undefined

export async function httpRequest<T = unknown>(config: HttpRequestConfig): Promise<HttpResponse<T>> {
    if (!sharedInstance) sharedInstance = new Impit({ browser: 'chrome', timeout: DEFAULT_TIMEOUT })
    const { url, init } = toInit(config)
    return send<T>(sharedInstance, url, init, config)
}

export default HttpClient
