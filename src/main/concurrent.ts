// Independent reads, with a fixed amount of work in flight and results in input order.
// A failure stops new work, but the owner keeps its lifetime until started reads settle.
export async function mapConcurrent<T, R>(
  values: readonly T[],
  limit: number,
  read: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let next = 0
  let failure: { reason: unknown } | undefined
  const worker = async () => {
    while (!failure && next < values.length) {
      const index = next++
      try {
        results[index] = await read(values[index]!, index)
      } catch (reason) {
        failure ??= { reason }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker))
  if (failure) throw failure.reason
  return results
}
