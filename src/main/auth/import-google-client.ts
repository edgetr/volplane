import { lstat, open } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import { z } from 'zod'
import { AppError } from '../errors'
import { Client } from './credential-store'

// Google's download also contains URLs. Never take an endpoint, scope or redirect from a file.
const DesktopDownload = z.object({
  installed: Client.extend({
    client_secret: z
      .string()
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/),
    project_id: z
      .string()
      .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)
      .optional()
  }).strip(),
  web: z.never().optional()
})
const LIMIT = 64 * 1024

export async function readGoogleClient(path: string) {
  try {
    if (!isAbsolute(path) || extname(path).toLowerCase() !== '.json') throw new Error()
    const info = await lstat(path)
    if (!info.isFile() || info.size > LIMIT) throw new Error()
    const file = await open(path, 'r')
    try {
      const data = Buffer.alloc(LIMIT + 1)
      const { bytesRead } = await file.read(data)
      if (bytesRead !== info.size || bytesRead > LIMIT) throw new Error()
      const { installed } = DesktopDownload.parse(JSON.parse(data.toString('utf8', 0, bytesRead)))
      const { project_id: project, ...client } = installed
      return { client, project }
    } finally {
      await file.close()
    }
  } catch {
    throw new AppError(
      'invalid',
      'Choose the JSON file Google gave you for a Desktop app. Web clients and service accounts won’t work.'
    )
  }
}
