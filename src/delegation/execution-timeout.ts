// Node turns larger timer delays into 1 ms. Split long budgets into chunks,
// and use a monotonic clock so wall-clock corrections do not change the budget.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1
const NS_PER_MS = 1_000_000n

export function startExecutionTimeout(timeoutMs: number, expire: () => void): () => void {
  const started = process.hrtime.bigint()
  const budget = BigInt(timeoutMs) * NS_PER_MS
  let timer: NodeJS.Timeout
  const tick = () => {
    const remaining = budget - (process.hrtime.bigint() - started)
    if (remaining <= 0n) expire()
    else {
      const delay = Number((remaining + NS_PER_MS - 1n) / NS_PER_MS)
      timer = setTimeout(tick, Math.min(delay, MAX_TIMER_DELAY_MS))
    }
  }
  timer = setTimeout(tick, Math.min(timeoutMs, MAX_TIMER_DELAY_MS))
  return () => clearTimeout(timer)
}
