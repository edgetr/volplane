import { render, screen, cleanup } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { DeliveryReport } from '../src/renderer/DeliveryReport'
afterEach(cleanup)
it('renders untrusted recipients as text', () => {
  const { container } = render(
    <DeliveryReport
      report={{
        recipients: [
          {
            finalRecipient: { addressType: 'other', address: '<img src=x onerror=alert(1)>' },
            action: 'failed',
            status: '5.1.1'
          }
        ],
        incomplete: true
      }}
    />
  )
  expect(screen.getByText('<img src=x onerror=alert(1)> (other)')).toBeTruthy()
  expect(container.querySelector('img')).toBeNull()
})
