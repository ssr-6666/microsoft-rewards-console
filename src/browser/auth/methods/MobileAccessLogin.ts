import { randomBytes } from 'crypto'
import type { Page } from 'patchright'
import { URLSearchParams } from 'url'

import { URLs } from '../../../constants/urls'
import type { MicrosoftRewardsBot } from '../../../index'

interface TokenResponse {
    access_token?: string
    error?: string
    error_description?: string
}

export class MobileAccessLogin {
    private static readonly MAX_ATTEMPTS = 2
    private clientId = '0000000040170455'
    private authUrl = URLs.auth.oauthAuthorize
    private redirectUrl = URLs.auth.oauthRedirect
    private tokenUrl = URLs.auth.oauthToken
    private scope = 'service::prod.rewardsplatform.microsoft.com::MBI_SSL'

    constructor(
        private bot: MicrosoftRewardsBot,
        private page: Page,
        private retryDelayMs = 3000
    ) {}

    /**
     * 获取移动应用 OAuth 访问令牌；默认优先复用与授权码同源的浏览器上下文通道（同代理出口与 TLS 栈），
     * 失败时自动回退至默认 HTTP 客户端，并在遇到授权码过期（invalid_grant）或临时故障时重新解析授权码重试。
     */
    async get(email: string): Promise<string> {
        try {
            const proxy = this.bot.currentAccount?.proxy
            const proxyOnlyBrowser = Boolean(proxy?.url?.trim() && !proxy.proxyHttp)
            let preferBrowserChannel = true
            const allowHttpFallback = !proxyOnlyBrowser
            let lastTokenResponse: TokenResponse | null = null

            for (let attempt = 1; attempt <= MobileAccessLogin.MAX_ATTEMPTS; attempt++) {
                const authorizeUrl = this.buildAuthorizeUrl(email)
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'LOGIN-APP',
                    `认证URL构建完成 (第 ${attempt}/${MobileAccessLogin.MAX_ATTEMPTS} 轮): ${authorizeUrl.origin}${authorizeUrl.pathname}`
                )

                const code = await this.resolveCode(authorizeUrl)
                if (!code) {
                    if (attempt < MobileAccessLogin.MAX_ATTEMPTS) {
                        this.bot.logger.warn(
                            this.bot.isMobile,
                            'LOGIN-APP',
                            `第 ${attempt} 轮未解析到移动OAuth代码，${this.retryDelayMs}ms 后重试`
                        )
                        await this.waitRetryDelay()
                        continue
                    }

                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN-APP',
                        '无法解析移动OAuth代码 - 本次运行将跳过应用活动'
                    )
                    return ''
                }

                this.bot.logger.debug(this.bot.isMobile, 'LOGIN-APP', '已解析OAuth代码，正在交换访问令牌')
                const payload = this.buildTokenPayload(code)
                const result = await this.exchangeWithFallback(payload, preferBrowserChannel, allowHttpFallback)
                lastTokenResponse = result.response
                if (result.httpChannelFailed) {
                    preferBrowserChannel = true
                }

                if (result.response?.access_token) {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN-APP', '移动访问令牌已接收')
                    return result.response.access_token
                }

                if (attempt < MobileAccessLogin.MAX_ATTEMPTS) {
                    const reason = result.response?.error ?? 'channel_unavailable'
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN-APP',
                        `第 ${attempt} 轮移动令牌交换未成功 (${reason})，等待 ${this.retryDelayMs}ms 后重新解析OAuth代码重试`
                    )
                    preferBrowserChannel = true
                    await this.waitRetryDelay()
                }
            }

            const error = lastTokenResponse?.error ?? 'unknown_error'
            const description = lastTokenResponse?.error_description ?? 'No access_token in token response'
            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-APP',
                `移动令牌交换失败 | error=${error} | description=${description}`
            )
            return ''
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'LOGIN-APP',
                `MobileAccess错误: ${error instanceof Error ? error.stack || error.message : String(error)}`
            )
            return ''
        }
    }

    private buildAuthorizeUrl(email: string): URL {
        const authorizeUrl = new URL(this.authUrl)
        authorizeUrl.searchParams.append('response_type', 'code')
        authorizeUrl.searchParams.append('client_id', this.clientId)
        authorizeUrl.searchParams.append('redirect_uri', this.redirectUrl)
        authorizeUrl.searchParams.append('scope', this.scope)
        authorizeUrl.searchParams.append('state', randomBytes(16).toString('hex'))
        authorizeUrl.searchParams.append('access_type', 'offline_access')
        authorizeUrl.searchParams.append('login_hint', email)
        return authorizeUrl
    }

    private buildTokenPayload(code: string): string {
        const data = new URLSearchParams()
        data.append('grant_type', 'authorization_code')
        data.append('client_id', this.clientId)
        data.append('code', code)
        data.append('redirect_uri', this.redirectUrl)
        data.append('scope', this.scope)
        return data.toString()
    }

    private async resolveCode(authorizeUrl: URL): Promise<string> {
        const directCode = await this.resolveCodeViaRequest(authorizeUrl)
        if (directCode) return directCode

        this.bot.logger.debug(
            this.bot.isMobile,
            'LOGIN-APP',
            '基于请求的OAuth未返回代码，通过当前浏览器上下文重试'
        )
        return this.resolveCodeViaBrowser(authorizeUrl)
    }

    private async exchangeWithFallback(
        body: string,
        preferBrowserChannel: boolean,
        allowHttpFallback: boolean
    ): Promise<{ response: TokenResponse | null; httpChannelFailed: boolean }> {
        if (preferBrowserChannel) {
            const browserRes = await this.exchangeCodeViaBrowser(body)
            if (browserRes?.access_token || browserRes?.error === 'invalid_grant' || !allowHttpFallback) {
                return { response: browserRes, httpChannelFailed: false }
            }

            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-APP',
                browserRes === null
                    ? '浏览器上下文通道交换移动令牌超时或无响应，正切换至默认HTTP通道重试'
                    : `浏览器上下文通道未返回可用令牌 (${browserRes.error ?? 'unknown_error'})，正切换至默认HTTP通道重试`
            )

            const httpRes = await this.exchangeCodeViaHttp(body)
            return {
                response: httpRes ?? browserRes,
                httpChannelFailed: httpRes === null
            }
        }

        const httpRes = await this.exchangeCodeViaHttp(body)
        if (httpRes?.access_token || httpRes?.error === 'invalid_grant') {
            return { response: httpRes, httpChannelFailed: false }
        }

        const httpChannelFailed = httpRes === null
        this.bot.logger.warn(
            this.bot.isMobile,
            'LOGIN-APP',
            httpChannelFailed
                ? '默认HTTP通道交换移动令牌超时或无响应，正切换至浏览器上下文通道重试'
                : `默认HTTP通道未返回可用令牌 (${httpRes?.error ?? 'unknown_error'})，正切换至浏览器上下文通道重试`
        )

        const browserRes = await this.exchangeCodeViaBrowser(body)
        return {
            response: browserRes ?? httpRes,
            httpChannelFailed
        }
    }

    private async exchangeCodeViaHttp(body: string): Promise<TokenResponse | null> {
        try {
            const response = await this.bot.http.request<TokenResponse>({
                url: this.tokenUrl,
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                data: body,
                timeout: 12000,
                retries: 0
            })

            const data = response?.data
            if (!data || typeof data !== 'object') return null
            return data
        } catch (error) {
            const errData = (error as { response?: { data?: unknown } })?.response?.data
            if (errData && typeof errData === 'object') {
                const tokenErr = errData as TokenResponse
                if (tokenErr.error || tokenErr.error_description || tokenErr.access_token) {
                    return tokenErr
                }
            }
            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `HTTP通道令牌请求异常: ${error instanceof Error ? error.message : String(error)}`
            )
            return null
        }
    }

    private async exchangeCodeViaBrowser(body: string): Promise<TokenResponse | null> {
        try {
            const response = await this.page.request.post(this.tokenUrl, {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                data: body,
                timeout: 25000
            })

            const rawText = await response.text()
            if (!rawText) return null

            const parsed = JSON.parse(rawText) as TokenResponse
            return parsed && typeof parsed === 'object' ? parsed : null
        } catch (error) {
            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `浏览器上下文通道令牌请求异常: ${error instanceof Error ? error.message : String(error)}`
            )
            return null
        }
    }

    private waitRetryDelay(): Promise<void> {
        if (this.retryDelayMs <= 0) return Promise.resolve()
        return new Promise(resolve => setTimeout(resolve, this.retryDelayMs))
    }

    private async resolveCodeViaRequest(authorizeUrl: URL): Promise<string> {
        try {
            this.bot.logger.debug(this.bot.isMobile, 'LOGIN-APP', '通过请求解析移动OAuth代码')

            const response = await this.page.request.get(authorizeUrl.href, { maxRedirects: 20, timeout: 30000 })
            const finalUrl = response.url()

            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `OAuth请求解析完成 → ${this.safeUrl(finalUrl)} (状态 ${response.status()})`
            )

            return this.extractCode(finalUrl)
        } catch (error) {
            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `OAuth代码请求失败: ${error instanceof Error ? error.message : String(error)}`
            )
            return ''
        }
    }

    private async resolveCodeViaBrowser(authorizeUrl: URL): Promise<string> {
        let oauthPage: Page | null = null

        try {
            oauthPage = await this.page.context().newPage()
            await oauthPage.goto(authorizeUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 })

            let code = this.extractCode(oauthPage.url())
            if (code) return code

            await oauthPage
                .waitForURL(url => url.pathname.toLowerCase() === '/oauth20_desktop.srf', { timeout: 30000 })
                .catch(() => {})

            code = this.extractCode(oauthPage.url())
            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `OAuth浏览器解析完成 → ${this.safeUrl(oauthPage.url())} | code=${code ? 'present' : 'missing'}`
            )

            return code
        } catch (error) {
            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `OAuth浏览器回退失败: ${error instanceof Error ? error.message : String(error)}`
            )
            return ''
        } finally {
            await oauthPage?.close().catch(() => {})
        }
    }

    private extractCode(rawUrl: string): string {
        try {
            const url = new URL(rawUrl)
            if (url.pathname.toLowerCase() !== '/oauth20_desktop.srf') return ''
            return url.searchParams.get('code') ?? ''
        } catch {
            return ''
        }
    }

    private safeUrl(rawUrl: string): string {
        try {
            const url = new URL(rawUrl)
            const error = url.searchParams.get('error')
            return `${url.origin}${url.pathname}${error ? `?error=${encodeURIComponent(error)}` : ''}`
        } catch {
            return '(invalid URL)'
        }
    }
}
