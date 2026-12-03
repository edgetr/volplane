import { open } from 'node:fs/promises'

// What POSIX ownership and modes can say about a private file. Windows reports uid 0 and made-up
// modes for every file and keeps a user's files private through the profile folder's ACL instead,
// so there these checks pass and the owner-only intent rests on where the file lives.
export const posix = process.platform !== 'win32'
export const ownedByUser = (info: { uid: number }) => !posix || info.uid === process.getuid?.()
export const hasMode = (info: { mode: number }, mode: number) => !posix || (info.mode & 0o777) === mode

// Makes a rename inside the directory durable. Windows has no directory fsync (a directory handle
// can't be flushed); NTFS journals the rename itself.
export async function syncDirectory(path: string) {
  if (!posix) return
  const directory = await open(path, 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}
