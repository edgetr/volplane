import { z } from 'zod'

export const Settings = z
  .object({
    theme: z.enum(['system', 'light', 'dark']),
    density: z.enum(['compact', 'comfortable']),
    textScale: z.union([z.literal(100), z.literal(125), z.literal(150), z.literal(200)]),
    notifications: z.boolean(),
    notificationPreview: z.enum(['full', 'sender', 'hidden']),
    badge: z.boolean(),
    openAtLogin: z.boolean().default(false),
    // No longer read: Ask AI opens beside a conversation the user opens, without taking focus.
    // Kept so settings saved by an earlier build still read.
    askWithConversation: z.boolean().default(true),
    // The left navigation shows its labels, splits and counts (expanded) rather than icons only.
    // Kept for wide windows; a narrow window opens it over the mail for the moment instead.
    sidebar: z.boolean().default(false),
    // The welcome that teaches the basics on the real Inbox: shown once on this computer (after
    // sign-in, or on the first launch of 1.0.0), then never again unless asked for from Help.
    welcome: z.enum(['pending', 'done']).default('pending'),
    // The first send after the welcome says Undo works while it counts down; then never again.
    sendHint: z.enum(['off', 'pending', 'shown']).default('off'),
    // The Inbox's AI setup card was put away with Not now; Settings → AI still sets AI up.
    aiCard: z.enum(['show', 'dismissed']).default('show'),
    // How often switching accounts with the pointer has said which key does it (⌘1, ⌘2…): the
    // first three times, then never again.
    accountKeyHint: z.number().int().min(0).max(3).default(0)
  })
  .strict()
export type Settings = z.infer<typeof Settings>
// textScale is the app's one zoom: Settings → Appearance → Zoom and View → Zoom In, Zoom Out and
// Actual Size step through these, and main applies it as each window's zoom factor.
export const ZOOM_STEPS = [100, 125, 150, 200] as const satisfies readonly Settings['textScale'][]
export function zoomStep(
  scale: Settings['textScale'],
  direction: 1 | -1 | 0
): Settings['textScale'] | null {
  if (direction === 0) return scale === 100 ? null : 100
  return ZOOM_STEPS[ZOOM_STEPS.indexOf(scale) + direction] ?? null
}
export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  density: 'compact',
  textScale: 100,
  notifications: true,
  notificationPreview: 'sender',
  badge: true,
  openAtLogin: false,
  askWithConversation: true,
  sidebar: false,
  welcome: 'pending',
  sendHint: 'off',
  aiCard: 'show',
  accountKeyHint: 0
}
