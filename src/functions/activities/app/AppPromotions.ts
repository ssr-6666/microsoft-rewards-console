import { BaseActivity } from '../BaseActivity'
import type { AppDashboardData } from '../../../interface/AppDashBoardData'

export class AppPromotions extends BaseActivity {
    public async run(data: AppDashboardData): Promise<boolean> {
        try {
            const rawPromotions = data?.response?.promotions
            if (!Array.isArray(rawPromotions)) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'APP-PROMOTIONS',
                    'App 仪表板缺少 promotions 列表，跳过应用推广'
                )
                return false
            }

            const pending = rawPromotions.filter(promotion => {
                const attributes = promotion?.attributes
                if (!attributes || typeof attributes !== 'object') return false
                if (
                    attributes['complete']?.toLowerCase() !== 'false' ||
                    !attributes['offerid'] ||
                    attributes['type'] !== 'sapphire'
                ) {
                    return false
                }
                if (this.bot.config.skipNonPointTasks) {
                    const maxPoints = Number(attributes['pointmax'] ?? attributes['pointprogressmax'] ?? 0)
                    if (Number.isFinite(maxPoints) && maxPoints <= 0) return false
                }
                return true
            })

            if (!pending.length) {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'APP-PROMOTIONS',
                    '所有"应用推广"项目已完成'
                )
                return false
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'APP-PROMOTIONS',
                `开始解决"应用推广"项目 | remaining=${pending.length}`
            )
            for (const [index, promotion] of pending.entries()) {
                await this.bot.activities.doAppReward(promotion)
                if (index < pending.length - 1) {
                    await this.bot.utils.wait(this.bot.utils.randomDelay(5000, 15000))
                }
            }
            this.bot.logger.info(this.bot.isMobile, 'APP-PROMOTIONS', '"应用推广"项目处理完毕')
            return true
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'APP-PROMOTIONS',
                `应用推广处理出错: ${error instanceof Error ? error.message : String(error)}`
            )
            return false
        }
    }
}
