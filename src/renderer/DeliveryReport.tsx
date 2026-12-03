import type { DeliveryReport as Report } from '../shared/contracts'

export function DeliveryReport({ report }: { report: Report }) {
  return (
    <section className="delivery-report" aria-label="Delivery report">
      <strong>Delivery report</strong>
      {report.recipients.length > 0 && (
        <ul>
          {report.recipients.map((recipient, index) => (
            <li key={index}>
              <span className="delivery-recipient">
                {recipient.finalRecipient.address}
                {recipient.finalRecipient.addressType.toLowerCase() !== 'rfc822' &&
                  ` (${recipient.finalRecipient.addressType})`}
              </span>
              <span>
                {recipient.action} ({recipient.status})
              </span>
            </li>
          ))}
        </ul>
      )}
      {report.incomplete && <p>Some recipient results are unavailable.</p>}
    </section>
  )
}
