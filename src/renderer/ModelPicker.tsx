import { useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { Command as Palette } from 'cmdk'
import type { AiModel, AiStatus } from '../shared/ai'
import { CheckIcon, ChevronDownIcon } from './icons'

// Searchable model list fetched live from the active provider. Featured rows are the
// provider's newest releases (and OpenRouter's free router); the rest is the whole catalog.
// Paid models are marked only where the provider also lists free ones (OpenRouter), so
// switching off the free router never goes unnoticed. Prices are USD per million tokens.
export const isPaid = (status: AiStatus, model: AiModel | null) =>
  status.provider === 'openrouter' && !!model && model.free === false
const usd = (value: number) =>
  `$${value.toLocaleString('en-US', { maximumFractionDigits: value < 1 ? 3 : 2 })}`
export const priceLabel = (model: AiModel) =>
  model.price ? `${usd(model.price.prompt)} in, ${usd(model.price.completion)} out per 1M` : null
// The full name, slug and price, one per line, offered on hover only for a row that clips something.
const hover = (model: AiModel, price: string | null) =>
  [model.name, model.slug !== model.name ? model.slug : null, price].filter(Boolean).join('\n')
// Set from the item's own pointer handler, which runs before the tooltip layer's window listener.
const nameWhenClipped = (row: HTMLElement, label: string) => {
  const name = row.querySelector<HTMLElement>('.model-name')
  if (name && name.scrollWidth > name.clientWidth) row.dataset.tip = label
  else delete row.dataset.tip
}
// Plain substring matching: every typed word must appear in the name or slug, so a search
// for "astra" does not fuzzy-match unrelated models.
const filter = (value: string, search: string, keywords?: string[]) => {
  const names = [value, ...(keywords ?? [])].map((text) => text.toLowerCase())
  const haystack = names.join(' ')
  const terms = search.toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.every((term) => haystack.includes(term))) return 0
  return names.some((name) => name.startsWith(terms[0] ?? '')) ? 1 : 0.5
}
export function ModelPicker({
  status,
  disabled,
  onSelect,
  onReload
}: {
  status: AiStatus
  disabled?: boolean
  onSelect: (slug: string) => void
  onReload: () => void
}) {
  const [open, setOpen] = useState(false)
  const models = status.models
  const current = models.find((model) => model.slug === status.selectedModel) ?? null
  const featured = models.filter((model) => model.featured)
  const rest = featured.length ? models.filter((model) => !model.featured) : models
  const currentPaid = isPaid(status, current)
  const label = current
    ? current.name
    : status.modelState === 'loading'
      ? 'Loading models…'
      : models.length
        ? 'Choose a model'
        : 'No models'
  const item = (model: AiModel) => {
    const selected = model.slug === status.selectedModel
    const paid = isPaid(status, model)
    const price = paid ? priceLabel(model) : null
    return (
      <Palette.Item
        key={model.slug}
        value={model.slug}
        keywords={[model.name]}
        className={selected ? 'on' : undefined}
        onPointerOver={(event) => nameWhenClipped(event.currentTarget, hover(model, price))}
        onSelect={() => {
          setOpen(false)
          if (!selected) onSelect(model.slug)
        }}
      >
        <span className="model-name">{model.name}</span>
        {(paid || model.free) && (
          <span className="model-price">{model.free ? 'Free' : (price ?? 'Paid')}</span>
        )}
        <span className="model-check">{selected && <CheckIcon size={14} />}</span>
      </Palette.Item>
    )
  }
  return (
    <Popover.Root modal open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          className="select-button"
          disabled={disabled || !models.length}
          aria-label={`Model: ${label}${currentPaid ? ', paid' : ''}`}
        >
          <span>{label}</span>
          {currentPaid && <i className="chip paid">Paid</i>}
          <ChevronDownIcon size={14} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="model-popover"
          aria-label="Choose a model"
          align="end"
          sideOffset={6}
          collisionPadding={12}
        >
          <Palette label="Choose a model" loop filter={filter}>
            <Palette.Input placeholder="Search models…" aria-label="Search models" />
            <Palette.List>
              <Palette.Empty>No matching models</Palette.Empty>
              {featured.length > 0 && (
                <Palette.Group heading="Featured">{featured.map(item)}</Palette.Group>
              )}
              {rest.length > 0 && (
                <Palette.Group heading={featured.length ? 'More models' : undefined}>
                  {rest.map(item)}
                </Palette.Group>
              )}
            </Palette.List>
            <div className="model-foot">
              <button
                className="text-button"
                disabled={status.modelState === 'loading'}
                onClick={onReload}
              >
                {status.modelState === 'loading' ? 'Loading models…' : 'Reload models'}
              </button>
            </div>
          </Palette>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
