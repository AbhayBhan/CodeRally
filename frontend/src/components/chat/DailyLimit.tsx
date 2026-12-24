import { useEffect, useState } from 'react'
import { dailyLimits, modelLabel, type DailyUsage, type Limit } from '@rally/shared'
import { compact, time } from '../../utils/format'

const whose = (limit: Limit, model: string) =>
  limit.scope === 'you'
    ? 'your daily limit'
    : limit.scope === 'company'
      ? `your company's daily limit for ${modelLabel(model)}`
      : 'the shared daily limit for all models'

// Warns above the message box when a daily token limit is close or used up.
export function DailyLimit({ usage, model }: { usage?: DailyUsage; model: string }) {
  const [now, tick] = useState(Date.now)
  // Clears itself at the reset.
  useEffect(() => {
    if (!usage) return
    tick(Date.now())
    const wait = usage.resets - Date.now()
    if (wait <= 0) return
    const timer = setTimeout(() => tick(Date.now()), wait + 500)
    return () => clearTimeout(timer)
  }, [usage])
  const limit = dailyLimits(usage, model, now).find((l) => l.state !== 'fine')
  if (!usage || !limit) return null
  const percent = Math.min(100, Math.round((limit.used / limit.cap) * 100))
  const amount = `${compact(limit.used)} of ${compact(limit.cap)} tokens`
  return (
    <div className={'daily-limit ' + limit.state} role="status">
      <p>
        {limit.state === 'reached' ? (
          <>
            <b>Rally has reached {whose(limit, model)}.</b> {amount} used.{' '}
            {limit.scope === 'company' ? 'Choose another model, or wait until ' : 'It resets at '}
            {time(usage.resets)}.
          </>
        ) : (
          <>
            <b>
              {percent}% of {whose(limit, model)} used.
            </b>{' '}
            {compact(Math.max(0, limit.cap - limit.used))} tokens left until {time(usage.resets)}.
          </>
        )}
      </p>
      <span className="limit-bar" aria-hidden>
        <i style={{ width: percent + '%' }} />
      </span>
    </div>
  )
}
