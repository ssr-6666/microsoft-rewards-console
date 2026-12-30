import { URLs } from '../../../constants/urls'
import { BaseActivity } from '../BaseActivity'
import type { ParentQuest, QuestChild } from '../../../browser/ReactFunc'
import type { BasePromotion, DashboardData, PunchCard } from '../../../interface/DashboardData'

export class PunchCards extends BaseActivity {
    public async runMobile(data: DashboardData): Promise<boolean> {
        try {
            return await this.run(data)
        } catch (error) {
            this.bot.logger.error(
                'main',
                'PUNCHCARD',
                `移动端打卡任务失败 | ${error instanceof Error ? error.message : String(error)}`
            )
            return false
        }
    }

    public async runDesktop(): Promise<boolean> {
        if (!this.bot.config.workers.doPunchCards) return false

        let data: DashboardData
        try {
            data = await this.bot.browser.func.getDashboardData(this.bot.cookies.desktop)
        } catch (error) {
            this.bot.logger.warn(
                'main',
                'PUNCHCARD',
                `桌面端打卡数据不可用 | ${error instanceof Error ? error.message : String(error)}`
            )
            return false
        }

        try {
            return await this.run(data)
        } catch (error) {
            this.bot.logger.error(
                'main',
                'PUNCHCARD',
                `桌面端打卡任务失败 | ${error instanceof Error ? error.message : String(error)}`
            )
            return false
        }
    }

    private async run(data: DashboardData): Promise<boolean> {
        const parents = await this.getParentQuests()
        if (!parents) return false

        const apiById = new Map(
            (data.dashboard.punchCards ?? [])
                .filter(card => card.parentPromotion?.offerId)
                .map(card => [card.parentPromotion.offerId, card] as const)
        )

        this.mergeApiParents(parents, apiById)
        const handledParents = this.bot.handledPunchCardParentIds
        const pending = parents.filter(parent => {
            if (parent.complete) return false
            if (handledParents?.has(parent.offerId)) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `跳过已在本轮前序平台完成的打卡任务 "${parent.title || parent.offerId}"`
                )
                return false
            }
            return !this.bot.config.skipNonPointTasks || parent.pointProgressMax > 0
        })

        if (!pending.length) {
            this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', '没有可执行的任务')
            return false
        }

        this.bot.logger.info(
            this.bot.isMobile,
            'PUNCHCARD',
            `发现 ${pending.length} 个未完成任务 | apiMatched=${pending.filter(parent => apiById.has(parent.offerId)).length}`
        )

        let executedAny = false
        for (const parent of pending) {
            try {
                const executed = await this.solvePunchCard(parent, apiById.get(parent.offerId))
                if (executed) executedAny = true
            } catch (error) {
                this.bot.logger.error(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `解决任务 "${parent.title || parent.offerId}" 时出错 | message=${
                        error instanceof Error ? error.message : String(error)
                    }`
                )
            }
        }

        this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', '任务处理完毕')
        return executedAny
    }

    private async getParentQuests(): Promise<ParentQuest[] | null> {
        try {
            const earn = await this.bot.browser.func.getRewardsPageHtml(URLs.rewards.earn, '/earn')
            if (!earn) {
                this.bot.logger.warn(this.bot.isMobile, 'PUNCHCARD', '/earn 不可用 - 无法获取任务列表')
                return null
            }

            const parents = this.bot.browser.react.snapshotQuestList(earn)
            if (parents.length) return parents

            const dashboard = await this.bot.browser.func.getRewardsPageHtml(URLs.rewards.dashboard, '/dashboard')
            return dashboard ? this.bot.browser.react.snapshotQuestList(earn, dashboard) : parents
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'PUNCHCARD',
                `获取任务列表失败 | ${error instanceof Error ? error.message : String(error)}`
            )
            return null
        }
    }

    private mergeApiParents(parents: ParentQuest[], apiById: Map<string, PunchCard>): void {
        const seen = new Set(parents.map(parent => parent.offerId))

        for (const card of apiById.values()) {
            const promotion = card.parentPromotion
            if (!promotion?.offerId || seen.has(promotion.offerId)) continue

            parents.push({
                offerId: promotion.offerId,
                title: promotion.title ?? '',
                pointProgressMax: promotion.pointProgressMax ?? 0,
                complete: Boolean(promotion.complete)
            })
            seen.add(promotion.offerId)
        }

        for (const parent of parents) {
            if (parent.pointProgressMax > 0) continue
            parent.pointProgressMax = apiById.get(parent.offerId)?.parentPromotion?.pointProgressMax ?? 0
        }
    }

    private async solvePunchCard(parent: ParentQuest, apiCard: PunchCard | undefined): Promise<boolean> {
        const parentId = parent.offerId
        const title = parent.title || apiCard?.parentPromotion?.title || parentId
        const children = await this.getQuestChildren(parentId, title)
        if (!children) return false

        const apiChildById = new Map(
            (apiCard?.childPromotions ?? [])
                .filter(child => child.offerId)
                .map(child => [child.offerId, child] as const)
        )
        const ordered = [...children].sort(
            (left, right) =>
                (apiChildById.get(left.offerId)?.priority ?? left.priority ?? Number.MAX_SAFE_INTEGER) -
                (apiChildById.get(right.offerId)?.priority ?? right.priority ?? Number.MAX_SAFE_INTEGER)
        )

        const handledChildren = this.bot.handledPunchCardChildIds
        const freshReportable = ordered.filter(child => child.reportable && !handledChildren?.has(child.offerId))
        if (freshReportable.length === 0) {
            this.bot.logger.debug(
                this.bot.isMobile,
                'PUNCHCARD',
                `跳过 "${title}"：本轮无新增可上报子任务（已去重或已完成）`
            )
            return false
        }

        this.bot.logger.info(
            this.bot.isMobile,
            'PUNCHCARD',
            `正在解决 "${title}" | children=${ordered.length} | reportable=${freshReportable.length}`
        )

        const startBalance = this.bot.userData.currentPoints
        let reported = 0
        let remaining = 0
        let attempted = 0

        for (const child of ordered) {
            const apiChild = apiChildById.get(child.offerId)

            if (handledChildren?.has(child.offerId)) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `跳过 ${child.offerId}：已在本轮前序平台成功上报`
                )
                continue
            }

            if (!child.reportable) {
                remaining += 1
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `跳过 ${child.offerId}：不可上报（locked=${child.isLocked} disabled=${child.isDisabled} done=${child.isCompleted} hash=${Boolean(child.hash)}）`
                )
                continue
            }

            if (this.isSearchQuotaChild(child, apiChild)) {
                remaining += 1
                this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', `跳过 ${child.offerId}：多天搜索任务`)
                continue
            }

            let succeeded: boolean
            if (this.isClaimChild(child, apiChild)) {
                if (!this.bot.config.autoClaimPunchcardRewards) {
                    remaining += 1
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'PUNCHCARD',
                        `"${title}" 的奖励可手动兑换 | offerId=${child.offerId}`
                    )
                    continue
                }
                attempted += 1
                succeeded = await this.bot.activities.doClaimReward(child, parentId)
            } else {
                attempted += 1
                succeeded = await this.reportQuestChild(child, parentId)
            }

            if (succeeded) {
                reported += 1
                handledChildren?.add(child.offerId)
            } else {
                remaining += 1
            }
            await this.bot.utils.wait(this.bot.utils.randomDelay(5000, 12000))
        }

        if (remaining === 0 && reported > 0) {
            this.bot.handledPunchCardParentIds?.add(parentId)
        }

        const gained = Math.max(0, this.bot.userData.currentPoints - startBalance)
        this.bot.logger.info(
            this.bot.isMobile,
            'PUNCHCARD',
            `任务 "${title}" ${remaining === 0 && reported > 0 ? 'COMPLETE' : 'in progress'} | reported=${reported}` +
                `${remaining ? ` | remaining=${remaining}` : ''} | pointsGained=${gained}` +
                ` | currentBalance=${this.bot.userData.currentPoints}` +
                `${parent.pointProgressMax > 0 ? ` | targetPoints=${parent.pointProgressMax}` : ''}`,
            gained > 0 ? 'green' : undefined
        )
        return attempted > 0
    }

    private async getQuestChildren(parentId: string, title: string): Promise<QuestChild[] | null> {
        try {
            const questUrl = URLs.rewards.quest(parentId)
            const html = await this.bot.browser.func.getRewardsPageHtml(questUrl, `/earn/quest/${parentId}`)
            if (!html) {
                this.bot.logger.warn(this.bot.isMobile, 'PUNCHCARD', `"${title}" 的任务页面不可用`)
                return null
            }

            const children = this.bot.browser.react.snapshotQuestPage(html)
            if (!children.length) {
                this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', `"${title}" 没有可执行的子任务`)
                return null
            }
            return children
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'PUNCHCARD',
                `获取 "${title}" 的任务页面失败 | ${error instanceof Error ? error.message : String(error)}`
            )
            return null
        }
    }

    private async reportQuestChild(
        child: QuestChild,
        parentId: string,
        allowSessionRepair = true
    ): Promise<boolean> {
        const actionId = this.bot.nextActions.reportActivity
        if (!actionId) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'PUNCHCARD',
                `跳过 ${child.offerId}：未发现 "reportActivity"`
            )
            return false
        }
        if (!child.hash) {
            this.bot.logger.warn(this.bot.isMobile, 'PUNCHCARD', `跳过 ${child.offerId}：没有有效的 hash`)
            return false
        }

        const oldBalance = this.bot.userData.currentPoints
        try {
            const questUrl = URLs.rewards.quest(parentId)
            const { status, acknowledged, availablePoints } = await this.bot.browser.func.reportServerAction(
                actionId,
                [
                    child.hash,
                    11,
                    {
                        offerid: child.offerId,
                        isPromotional: '$undefined',
                        timezoneOffset: this.bot.userData.timezoneOffset
                    }
                ],
                {
                    url: questUrl,
                    referer: questUrl,
                    routerStateTree: this.bot.browser.react.questRouterStateTree(parentId)
                }
            )

            if (!acknowledged && allowSessionRepair) {
                const refreshed = await this.bot.refreshCurrentRewardsContext(`punchcard-child:${child.offerId}`)
                if (refreshed) {
                    return await this.reportQuestChild(child, parentId, false)
                }
            }

            const newBalance = availablePoints ?? (await this.bot.browser.func.getCurrentPoints())
            const rawDelta = newBalance - oldBalance
            const gained = Math.max(0, rawDelta)
            if (Number.isFinite(newBalance)) {
                this.bot.userData.currentPoints = newBalance
            }
            if (gained > 0) {
                this.bot.userData.gainedPoints = (this.bot.userData.gainedPoints ?? 0) + gained
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'PUNCHCARD',
                `已上报子任务 | offerId=${child.offerId} | status=${status} | acknowledged=${acknowledged}` +
                    ` | pointsGained=${gained} | currentBalance=${newBalance}`,
                gained > 0 || acknowledged ? 'green' : undefined
            )
            return Boolean(acknowledged || gained > 0)
        } catch (error) {
            if (allowSessionRepair) {
                const refreshed = await this.bot.refreshCurrentRewardsContext(`punchcard-child:${child.offerId}`)
                if (refreshed) {
                    return await this.reportQuestChild(child, parentId, false)
                }
            }
            this.bot.logger.error(
                this.bot.isMobile,
                'PUNCHCARD',
                `上报子任务出错 | offerId=${child.offerId} | message=${
                    error instanceof Error ? error.message : String(error)
                }`
            )
            return false
        }
    }

    private isSearchQuotaChild(child: QuestChild, promotion?: BasePromotion): boolean {
        if (promotion) {
            const type = (promotion.promotionType ?? '').toLowerCase()
            const attributeType = String(this.getAttribute(promotion, 'type') ?? '').toLowerCase()
            const progressMax = Number(promotion.activityProgressMax ?? 0)
            if (type === 'search' || attributeType === 'search' || progressMax > 1) return true
        }
        const childType = (child.promotionType ?? '').toLowerCase()
        if (childType.includes('search') || (child.activityProgressMax ?? 0) > 1) return true
        return /search/i.test(child.offerId) && /(day|streak|\dx)/i.test(child.offerId)
    }

    private isClaimChild(child: QuestChild, promotion?: BasePromotion): boolean {
        const dest = (promotion?.destinationUrl ?? child.destinationUrl ?? '').toLowerCase()
        if (/\/redeem(?:\/|\?|$)/.test(dest) || /redeem\.microsoft\.com/.test(dest)) return true
        if (/(redeem|claim|(?<!url)reward)/i.test(child.offerId)) return true
        const titleText = child.title ?? ''
        if (/(?:redeem\s+now|claim\s+(?:your\s+)?reward|立即兑换|兑换奖励|领取奖励)/i.test(titleText)) return true
        return false
    }

    private getAttribute(promotion: BasePromotion, key: string): unknown {
        const attributes = promotion.attributes
        if (!attributes || typeof attributes !== 'object') return undefined
        return (attributes as Record<string, unknown>)[key]
    }
}
