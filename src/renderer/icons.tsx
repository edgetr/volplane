import type { ReactNode } from 'react'

const icon = (path: ReactNode) =>
  function Icon({ size = 16 }: { size?: number }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {path}
      </svg>
    )
  }

export const ArchiveIcon = icon(<path d="M5 12.5l4.5 4.5L19 7.5" />)
export const ClockIcon = icon(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </>
)
// A bell: reminders.
export const BellIcon = icon(
  <>
    <path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5h-14z" />
    <path d="M10 20.5a2 2 0 0 0 4 0" />
  </>
)
// A clock with an arrow running back around it: earlier chats.
export const HistoryIcon = icon(
  <>
    <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" />
    <path d="M4.5 4.5V9H9M12 8v4l2.5 2" />
  </>
)
export const StarIcon = icon(
  <path d="M12 3.8l2.5 5.2 5.6.7-4.1 3.9 1 5.6-5-2.7-5 2.7 1-5.6-4.1-3.9 5.6-.7z" />
)
export const TagIcon = icon(
  <>
    <path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.4 1.4 0 0 1 0 2l-6.2 6.2a1.4 1.4 0 0 1-2 0z" />
    <circle cx="8" cy="8" r="1.2" />
  </>
)
export const TrashIcon = icon(
  <path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2h9.2l.9-12.2M10 10.5v5.5M14 10.5v5.5" />
)
export const SearchIcon = icon(
  <>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="M15 15l5 5" />
  </>
)
export const ComposeIcon = icon(<path d="M15.5 4.5l4 4L9 19H5v-4zM13.5 6.5l4 4" />)
export const ArrowLeftIcon = icon(<path d="M19 12H5M11 6l-6 6 6 6" />)
export const ArrowUpIcon = icon(<path d="M12 19V5M6 11l6-6 6 6" />)
export const ReplyAllIcon = icon(<path d="M8 7l-5 5 5 5M13 7l-5 5 5 5M8 12h7a5 5 0 0 1 5 5v1.5" />)
export const ForwardIcon = icon(<path d="M14 7l5 5-5 5M19 12h-9a5 5 0 0 0-5 5v1.5" />)
export const AskIcon = icon(
  <path d="M6 5.5h12A1.5 1.5 0 0 1 19.5 7v8a1.5 1.5 0 0 1-1.5 1.5h-6.5l-4 3v-3H6A1.5 1.5 0 0 1 4.5 15V7A1.5 1.5 0 0 1 6 5.5zM9.5 11h.01M12 11h.01M14.5 11h.01" />
)
export const ChevronUpIcon = icon(<path d="M6 15l6-6 6 6" />)
export const ChevronDownIcon = icon(<path d="M6 9l6 6 6-6" />)
export const PaperclipIcon = icon(
  <path d="M19 11.5l-7.1 7.1a4.5 4.5 0 0 1-6.4-6.4l7.6-7.6a3 3 0 0 1 4.2 4.2l-7.5 7.5a1.5 1.5 0 0 1-2.1-2.1l6.8-6.8" />
)
export const FileIcon = icon(
  <path d="M14 3.5H6a1 1 0 0 0-1 1v15a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-11L14 3.5zM14 3.5v5h5M8 13h8M8 16.5h6" />
)
export const FolderIcon = icon(
  <path d="M3.5 7.5V6a1 1 0 0 1 1-1h5l2 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1V7.5z" />
)
export const MoreIcon = icon(
  <>
    <circle cx="5.5" cy="12" r="1" fill="currentColor" />
    <circle cx="12" cy="12" r="1" fill="currentColor" />
    <circle cx="18.5" cy="12" r="1" fill="currentColor" />
  </>
)
// AI: a filled four-point star with curved sides and a dot, solid so it stays crisp at 14–16px,
// where an outlined star blurs.
export const SparkleIcon = icon(
  <>
    <path
      d="M11 4C11.7 9.2 13.8 11.3 19 12 13.8 12.7 11.7 14.8 11 20 10.3 14.8 8.2 12.7 3 12 8.2 11.3 10.3 9.2 11 4Z"
      fill="currentColor"
      stroke="none"
    />
    <circle cx="18.5" cy="5.5" r="1.6" fill="currentColor" stroke="none" />
  </>
)
export const RefreshIcon = icon(<path d="M19 12a7 7 0 1 1-2.05-4.95M19 4.5V8h-3.5" />)
export const CopyIcon = icon(
  <>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
    <path d="M15.5 8.5V7a2.5 2.5 0 0 0-2.5-2.5H7A2.5 2.5 0 0 0 4.5 7v6A2.5 2.5 0 0 0 7 15.5h1.5" />
  </>
)
export const CloseIcon = icon(<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />)
export const MailIcon = icon(
  <>
    <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
    <path d="M4 7l8 6 8-6" />
  </>
)
export const SnippetIcon = icon(
  <path d="M9 4.5c-2 0-2.5 1-2.5 2.5v2.5c0 1.2-.8 2.5-2 2.5 1.2 0 2 1.3 2 2.5V17c0 1.5.5 2.5 2.5 2.5M15 4.5c2 0 2.5 1 2.5 2.5v2.5c0 1.2.8 2.5 2 2.5-1.2 0-2 1.3-2 2.5V17c0 1.5-.5 2.5-2.5 2.5" />
)
export const DownloadIcon = icon(<path d="M12 4.5v10M7.5 10.5l4.5 4.5 4.5-4.5M5 19.5h14" />)
export const EyeIcon = icon(
  <>
    <path d="M2.8 12s3.4-6.5 9.2-6.5 9.2 6.5 9.2 6.5-3.4 6.5-9.2 6.5S2.8 12 2.8 12z" />
    <circle cx="12" cy="12" r="2.6" />
  </>
)
export const PopoutIcon = icon(
  <path d="M13.5 4.5h6v6M19.5 4.5l-8 8M17 14v4.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1H10" />
)
export const CheckIcon = icon(<path d="M5 12.5l4.5 4.5L19 7.5" />)
export const PlusIcon = icon(<path d="M12 5v14M5 12h14" />)
export const QuestionIcon = icon(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M9.6 9.5a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.1-2.4 3.6M12 16.8v.2" />
  </>
)
export const CommandIcon = icon(
  <path d="M9 9V6.5A2.5 2.5 0 1 0 6.5 9H9zm0 0v6m0-6h6m-6 6v2.5A2.5 2.5 0 1 1 6.5 15H9zm0 0h6m0-6V6.5A2.5 2.5 0 1 1 17.5 9H15zm0 0v6m0 0v2.5a2.5 2.5 0 1 0 2.5-2.5H15z" />
)
export const GearIcon = icon(
  <>
    <circle cx="12" cy="12" r="2.6" />
    <path d="M18.18 9.67L20.82 10.21L20.82 13.79L18.18 14.33L18.01 14.72L19.5 16.97L16.97 19.5L14.72 18.01L14.33 18.18L13.79 20.82L10.21 20.82L9.67 18.18L9.28 18.01L7.03 19.5L4.5 16.97L5.99 14.72L5.82 14.33L3.18 13.79L3.18 10.21L5.82 9.67L5.99 9.28L4.5 7.03L7.03 4.5L9.28 5.99L9.67 5.82L10.21 3.18L13.79 3.18L14.33 5.82L14.72 5.99L16.97 4.5L19.5 7.03L18.01 9.28z" />
  </>
)
export const EnvelopeOpenIcon = icon(
  <>
    <path d="M3.5 10l8.5-6 8.5 6v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />
    <path d="M4 10.5l8 5.5 8-5.5" />
  </>
)
// A downloaded update: the app comes round again, newer.
export const UpdateReadyIcon = icon(
  <>
    <path d="M19 12a7 7 0 1 1-2.05-4.95M19 4.5V8h-3.5" />
    <path d="M12 15.5v-6M9.5 12L12 9.5l2.5 2.5" />
  </>
)
// A reply Volplane AI drafted and is waiting on: a pen with a spark.
export const DraftedIcon = icon(
  <path d="M13.5 7.5l3 3L8 19H5v-3zM18 3v4M16 5h4" />
)
// The navigation's views.
export const InboxIcon = icon(
  <path d="M4 13.5l2.2-7.2a1.2 1.2 0 0 1 1.1-.8h9.4a1.2 1.2 0 0 1 1.1.8l2.2 7.2v4.3a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 17.8zM4 13.5h4.5l1 2h5l1-2H20" />
)
// Every account's Inbox: two trays, the second offset behind the first.
export const AllInboxesIcon = icon(
  <>
    <path d="M7.5 8.5V6.2A1.2 1.2 0 0 1 8.7 5h10.6a1.2 1.2 0 0 1 1.2 1.2v8.1a1.2 1.2 0 0 1-1.2 1.2H17" />
    <path d="M3.5 9.7a1.2 1.2 0 0 1 1.2-1.2h10.6a1.2 1.2 0 0 1 1.2 1.2v8.6a1.2 1.2 0 0 1-1.2 1.2H4.7a1.2 1.2 0 0 1-1.2-1.2zM3.5 14.5h3.3l1 1.7h4.4l1-1.7h3.3" />
  </>
)
export const SentIcon = icon(<path d="M20 4L9.8 14.2M20 4l-6.4 16-3.8-5.8L4 10.4z" />)
export const DraftsIcon = icon(
  <path d="M14 3.8H7a1.5 1.5 0 0 0-1.5 1.5v13.4A1.5 1.5 0 0 0 7 20.2h10a1.5 1.5 0 0 0 1.5-1.5V8.3zM14 3.8v4.5h4.5M9 13h6M9 16.3h4" />
)
export const OutboxIcon = icon(
  <path d="M4 13.5v4.3a1.2 1.2 0 0 0 1.2 1.2h13.6a1.2 1.2 0 0 0 1.2-1.2v-4.3M12 15V4.5M8 8.2l4-3.7 4 3.7" />
)
// Sends waiting for their time: the sent glyph with a small clock, so it reads apart from the
// reminder's clock.
export const ScheduledIcon = icon(
  <>
    <path d="M15 3.5L7.6 10.9M15 3.5l-4.6 11.5-2.8-4.1L3.5 8.1z" />
    <circle cx="16.8" cy="16.8" r="4.7" />
    <path d="M16.8 14.4v2.4l1.6 1" />
  </>
)
// Spam: a shield with a warning mark, so it reads apart from Help's circle.
export const SpamIcon = icon(
  <path d="M12 3.5l7 2.6v5.4c0 4.4-2.9 7.6-7 9-4.1-1.4-7-4.6-7-9V6.1zM12 8.2v4.3M12 15.6v.2" />
)
// The navigation's toggle: a window with its left column.
export const SidebarIcon = icon(
  <>
    <rect x="3.5" y="5" width="17" height="14" rx="2.2" />
    <path d="M9.5 5v14" />
  </>
)
