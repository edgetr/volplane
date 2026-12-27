import { useCallback, useEffect, useRef, useState } from 'react'

// An ordinary tick waits for a slow read. An action, however, needs a new snapshot
// even if the read started before the action hasn't returned yet.
export function useStatusPoll<T>(read: () => Promise<T>, interval: number, enabled = true) {
  const [snapshot, setSnapshot] = useState<{ read: typeof read; value: T }>()
  const [failed, setFailed] = useState(false)
  const current = useRef<{ read: typeof read; refresh: () => void } | null>(null)
  useEffect(() => {
    if (!enabled) return
    let serial = 0
    let pending = false
    const refresh = async () => {
      const attempt = ++serial
      pending = true
      try {
        const value = await read()
        if (attempt !== serial) return
        setSnapshot({ read, value })
        setFailed(false)
      } catch {
        if (attempt === serial) setFailed(true)
      } finally {
        if (attempt === serial) pending = false
      }
    }
    current.current = { read, refresh }
    setFailed(false)
    void refresh()
    const timer = setInterval(() => {
      if (!pending) void refresh()
    }, interval)
    return () => {
      serial++
      current.current = null
      clearInterval(timer)
    }
  }, [read, interval, enabled])
  const refresh = useCallback(() => {
    if (current.current?.read === read) current.current.refresh()
  }, [read])
  return { value: snapshot?.read === read ? snapshot.value : null, failed, refresh }
}
