import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

// A link is offered for copying only as a web or mail address; anything else gets no item.
export function copyableLink(url: string) {
  if (!url || url.length > 4096) return null
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(url).protocol) ? url : null
  } catch {
    return null
  }
}

// Non-editable app text: Look Up and Copy for a selection, Copy Link for a link, else nothing.
// The clipboard write and the dictionary lookup stay in main. Look Up is macOS's dictionary;
// without it (Windows) a selection offers Copy alone.
export function textMenu(
  params: Pick<ContextMenuParams, 'selectionText' | 'linkURL' | 'editFlags'>,
  actions: { lookUp?: () => void; copyLink: (url: string) => void }
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = []
  const selection = [...params.selectionText.trim().replace(/\s+/g, ' ')]
  if (selection.length && params.editFlags.canCopy) {
    const shown = selection.length > 24 ? `${selection.slice(0, 23).join('')}…` : selection.join('')
    if (actions.lookUp) items.push({ label: `Look Up “${shown}”`, click: actions.lookUp }, { type: 'separator' })
    items.push({ role: 'copy' })
  }
  const link = copyableLink(params.linkURL)
  if (link)
    items.push(...(items.length ? [{ type: 'separator' as const }] : []), {
      label: 'Copy Link',
      click: () => actions.copyLink(link)
    })
  return items
}
