// Shutdown waits on named tasks; if one is still pending after 10 s its name (never data) is logged,
// so a slow or stuck quit can be attributed during soak runs.
export async function settleNamed(tasks: Record<string, Promise<unknown> | null | undefined>) {
  const pending = new Set(Object.keys(tasks).filter((name) => tasks[name]))
  const warn = setTimeout(
    () => console.error(`Volplane quit waiting on: ${[...pending].join(', ')}`),
    10000
  )
  warn.unref?.()
  await Promise.allSettled(
    Object.entries(tasks)
      .filter((entry): entry is [string, Promise<unknown>] => !!entry[1])
      .map(([name, task]) => task.finally(() => pending.delete(name)))
  )
  clearTimeout(warn)
}
