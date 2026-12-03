// @vitest-environment node
import { expect, it } from 'vitest'
import { mapConcurrent } from '../src/main/concurrent'

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

it('keeps the cap while letting the next read pass a slow sibling, and preserves result order', async () => {
  const gates = Array.from({ length: 4 }, () => deferred<string>())
  const started: number[] = []
  const task = mapConcurrent(gates, 2, (gate, index) => { started.push(index); return gate.promise })
  expect(started).toEqual([0, 1])
  gates[1]!.resolve('one')
  await Promise.resolve()
  expect(started).toEqual([0, 1, 2])
  gates[2]!.resolve('two')
  await Promise.resolve()
  expect(started).toEqual([0, 1, 2, 3])
  gates[3]!.resolve('three')
  gates[0]!.resolve('zero')
  expect(await task).toEqual(['zero', 'one', 'two', 'three'])
})

it('stops new work after failure and retains ownership of reads already started', async () => {
  const slow = deferred<string>(), failed = deferred<string>()
  const started: number[] = []
  let ended = false
  const task = mapConcurrent([slow.promise, failed.promise, Promise.resolve('unused')], 2, (promise, index) => {
    started.push(index)
    return promise
  }).then(() => { ended = true }, (reason: unknown) => { ended = true; return { reason } })
  // Even a falsy rejection is a failure, rather than permission to keep reading.
  failed.reject(undefined)
  await Promise.resolve()
  expect(started).toEqual([0, 1])
  expect(ended).toBe(false)
  slow.resolve('done')
  expect(await task).toEqual({ reason: undefined })
  expect(ended).toBe(true)
  expect(started).toEqual([0, 1])
})
