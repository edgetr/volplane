import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, renderHook, waitFor } from '@testing-library/react'
import { useUpdates } from '../src/renderer/Update'
import type { UpdateStatus } from '../src/shared/updates'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const available: UpdateStatus = { current: '0.5.6', enabled: true, checking: false, checkedAt: 1,
  update: { state: 'available', version: '0.5.7', notes: ['Update fixes'] } }
const ready: UpdateStatus = { ...available,
  update: { state: 'ready', version: '0.5.7', notes: ['Update fixes'], waiting: null } }
const downloading: UpdateStatus = { ...available,
  update: { state: 'downloading', version: '0.5.7', notes: ['Update fixes'], percent: 20 } }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
function bridge(initial = available) {
  let latest = initial
  let listener: (value: UpdateStatus) => void = () => {}
  const api = {
    updateStatus: vi.fn(async () => latest),
    updateCheck: vi.fn(async () => latest),
    updateDownload: vi.fn(async () => latest),
    updateInstall: vi.fn(async () => latest),
    onUpdate: (callback: (value: UpdateStatus) => void) => {
      listener = callback
      return () => { listener = () => {} }
    }
  }
  vi.stubGlobal('volplane', api)
  return { api, set: (value: UpdateStatus) => { latest = value },
    push: (value: UpdateStatus) => { latest = value; listener(value) } }
}

it('reconciles the terminal download status even when only a progress event arrives', async () => {
  const h = bridge()
  const { result } = renderHook(() => useUpdates(true))
  await waitFor(() => expect(result.current.status).toEqual(available))
  h.api.updateDownload.mockImplementationOnce(async () => {
    h.push(downloading)
    h.set(ready)
    return downloading
  })
  await act(() => result.current.download())
  expect(result.current.status).toEqual(ready)
  await act(() => result.current.install())
  expect(h.api.updateInstall).toHaveBeenCalledOnce()
  expect(h.api.updateDownload).toHaveBeenCalledOnce()
})

it('a late action reply never replaces a newer ready event', async () => {
  const h = bridge(), download = deferred<UpdateStatus>()
  h.api.updateDownload.mockReturnValueOnce(download.promise)
  const { result } = renderHook(() => useUpdates(true))
  await waitFor(() => expect(result.current.status).toEqual(available))
  let pending!: Promise<UpdateStatus>
  act(() => { pending = result.current.download() })
  act(() => h.push(ready))
  await act(async () => { download.resolve(downloading); await pending })
  expect(result.current.status).toEqual(ready)
})

it('returning to the window recovers a missed ready notification without downloading again', async () => {
  const h = bridge()
  const { result } = renderHook(() => useUpdates(true))
  await waitFor(() => expect(result.current.status).toEqual(available))
  h.set(ready)
  fireEvent(window, new Event('focus'))
  await waitFor(() => expect(result.current.status).toEqual(ready))
  expect(h.api.updateDownload).not.toHaveBeenCalled()
})

it('a slower earlier read cannot replace a newer ready read with an old error', async () => {
  const h = bridge(), older = deferred<UpdateStatus>()
  const { result } = renderHook(() => useUpdates(true))
  await waitFor(() => expect(result.current.status).toEqual(available))
  h.api.updateStatus.mockReturnValueOnce(older.promise).mockResolvedValueOnce(ready)
  fireEvent(window, new Event('focus'))
  fireEvent(window, new Event('focus'))
  await waitFor(() => expect(result.current.status).toEqual(ready))
  await act(async () => { older.resolve({ ...available, update: { state: 'error', retry: 'download',
    version: '0.5.7', notes: [], message: 'Try again.' } }) })
  expect(result.current.status).toEqual(ready)
})

it('the initial snapshot cannot replace a ready event that arrived while it was read', async () => {
  const h = bridge(), initial = deferred<UpdateStatus>()
  h.api.updateStatus.mockReturnValueOnce(initial.promise)
  const { result } = renderHook(() => useUpdates(true))
  act(() => h.push(ready))
  await act(async () => initial.resolve(available))
  expect(result.current.status).toEqual(ready)
})

it('a failed action still reconciles main state, retaining an already downloaded update', async () => {
  const h = bridge(ready)
  const { result } = renderHook(() => useUpdates(true))
  await waitFor(() => expect(result.current.status).toEqual(ready))
  h.api.updateInstall.mockRejectedValueOnce(new Error('IPC interrupted'))
  await act(async () => { await expect(result.current.install()).rejects.toThrow('IPC interrupted') })
  expect(result.current.status).toEqual(ready)
  expect(h.api.updateDownload).not.toHaveBeenCalled()
})

it('a disabled window ignores late action replies and removes its focus listener', async () => {
  const h = bridge(), download = deferred<UpdateStatus>()
  h.api.updateDownload.mockReturnValueOnce(download.promise)
  const { result, rerender } = renderHook(({ enabled }) => useUpdates(enabled), { initialProps: { enabled: true } })
  await waitFor(() => expect(result.current.status).toEqual(available))
  let pending!: Promise<UpdateStatus>
  act(() => { pending = result.current.download() })
  rerender({ enabled: false })
  const reads = h.api.updateStatus.mock.calls.length
  await act(async () => { download.resolve(ready); await pending })
  fireEvent(window, new Event('focus'))
  expect(h.api.updateStatus).toHaveBeenCalledTimes(reads)
  expect(result.current.status).toEqual(available)
})
