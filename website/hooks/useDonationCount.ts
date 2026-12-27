import { useEffect, useState } from 'react'
import { STATS_URL } from '@/lib/site'

const POLL_MS = 60_000
const TIMEOUT_MS = 10_000

interface DonationStats {
  totalBushes: number | null
  totalDonors: number | null
  hasError: boolean
}

export function useDonationCount(): DonationStats {
  const [stats, setStats] = useState<DonationStats>({ totalBushes: null, totalDonors: null, hasError: false })

  useEffect(() => {
    let mounted = true
    let controller: AbortController
    let timeout: ReturnType<typeof setTimeout>
    let nextPoll: ReturnType<typeof setTimeout>

    async function poll() {
      controller = new AbortController()
      const { signal } = controller
      // The deadline also covers reading the body.
      timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)
      try {
        const response = await fetch(STATS_URL, { cache: 'no-store', signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const { totalBushes, totalDonors } = await response.json() as Record<string, unknown>
        // A response that arrives past the deadline is an error even if fetch did not reject.
        signal.throwIfAborted()
        if (typeof totalBushes !== 'number' || !Number.isSafeInteger(totalBushes) || totalBushes < 0 ||
          typeof totalDonors !== 'number' || !Number.isSafeInteger(totalDonors) || totalDonors < 0) {
          throw new Error('Invalid stats')
        }
        if (mounted) setStats({ totalBushes, totalDonors, hasError: false })
      } catch {
        // Keep the last good numbers.
        if (mounted) setStats((previous) => ({ ...previous, hasError: true }))
      }
      clearTimeout(timeout)
      if (mounted) nextPoll = setTimeout(poll, POLL_MS)
    }

    void poll()

    return () => {
      mounted = false
      clearTimeout(timeout)
      clearTimeout(nextPoll)
      controller.abort()
    }
  }, [])

  return stats
}
