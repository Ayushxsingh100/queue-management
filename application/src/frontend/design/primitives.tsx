import * as Dialog from '@radix-ui/react-dialog'
import { AlertCircle, Check, Clock3, Info, Moon, Sun, X } from 'lucide-react'
import { useId, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import symbolLight from './assets/samayvo-symbol-primary.svg'
import symbolDark from './assets/samayvo-symbol-white.svg'
import wordmarkLight from './assets/samayvo-primary.svg'
import wordmarkDark from './assets/samayvo-white.svg'
import type { Appearance } from './theme'

export function ProductMark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="product-mark">
      <img className="mark-light" src={symbolLight} alt="" width="28" height="28" />
      <img className="mark-dark" src={symbolDark} alt="" width="28" height="28" />
      {!compact && (
        <span>
          Samayvo <strong>Flow</strong>
        </span>
      )}
    </span>
  )
}

export function CompanyWordmark({ width = 148 }: { width?: number }) {
  const height = Math.round(width * (40 / 164))
  return (
    <span className="company-wordmark">
      <img className="mark-light" src={wordmarkLight} alt="Samayvo" width={width} height={height} />
      <img className="mark-dark" src={wordmarkDark} alt="Samayvo" width={width} height={height} />
    </span>
  )
}

export function Button({
  variant = 'secondary',
  size = 'default',
  className = '',
  type = 'button',
  ...props
}: ComponentProps<'button'> & {
  variant?: 'primary' | 'secondary' | 'quiet' | 'danger'
  size?: 'default' | 'compact'
}) {
  return (
    <button
      type={type}
      {...props}
      className={`sv-button sv-button--${variant}${size === 'compact' ? ' sv-button--compact' : ''} ${className}`.trim()}
    />
  )
}

export function Field({
  label,
  children,
  hint,
  wide = false,
  className = '',
}: {
  label: string
  children: ReactNode
  hint?: string
  wide?: boolean
  className?: string
}) {
  return (
    <label className={`sv-field${wide ? ' sv-field--wide' : ''} ${className}`.trim()}>
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const toneIcon = {
  neutral: Clock3,
  info: Info,
  success: Check,
  warning: Clock3,
  danger: AlertCircle,
} as const

export function Status({ tone = 'neutral', children, className = '' }: { tone?: Tone; children: ReactNode; className?: string }) {
  const Icon = toneIcon[tone]
  return (
    <span className={`sv-status ${className}`.trim()} data-tone={tone}>
      <Icon aria-hidden="true" />
      <span>{children}</span>
    </span>
  )
}

export function Message({
  title,
  children,
  tone = 'neutral',
  className = '',
}: {
  title?: string
  children: ReactNode
  tone?: Tone
  className?: string
}) {
  return (
    <div className={`sv-message ${className}`.trim()} data-tone={tone} role={tone === 'danger' ? 'alert' : 'status'}>
      {title && <strong>{title}</strong>}
      <div>{children}</div>
    </div>
  )
}

export function Tooltip({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId()
  const [dismissed, setDismissed] = useState(false)
  return (
    <span
      className="sv-tooltip"
      data-dismissed={dismissed}
      onKeyDown={event => {
        if (event.key === 'Escape') setDismissed(true)
      }}
      onMouseLeave={() => setDismissed(false)}
      onBlur={() => setDismissed(false)}
    >
      {children(id)}
      <span id={id} role="tooltip">
        {label}
      </span>
    </span>
  )
}

export function Modal({
  trigger,
  title,
  description,
  children,
  open,
  onOpenChange,
  initialFocus,
  wide = false,
}: {
  trigger?: ReactNode
  title: string
  description: string
  children: ReactNode
  open?: boolean
  onOpenChange?: (value: boolean) => void
  initialFocus?: RefObject<HTMLElement | null>
  wide?: boolean
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {trigger && <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>}
      <Dialog.Portal>
        <Dialog.Overlay className="sv-overlay" />
        <Dialog.Content
          className={`sv-dialog${wide ? ' sv-dialog--wide' : ''}`}
          onOpenAutoFocus={event => {
            if (initialFocus?.current) {
              event.preventDefault()
              initialFocus.current.focus()
            }
          }}
        >
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Description>{description}</Dialog.Description>
          <Dialog.Close asChild>
            <Button variant="quiet" className="icon-button dialog-close" aria-label="Close dialog">
              <X aria-hidden="true" />
            </Button>
          </Dialog.Close>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export const ModalClose = Dialog.Close

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'primary',
  busy = false,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'primary' | 'danger'
  busy?: boolean
  onConfirm: () => void | Promise<void>
}) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title} description={description}>
      <div className="dialog-actions">
        <ModalClose asChild>
          <Button variant="secondary" disabled={busy}>
            {cancelLabel}
          </Button>
        </ModalClose>
        <Button
          variant={tone === 'danger' ? 'danger' : 'primary'}
          disabled={busy}
          onClick={() => {
            void onConfirm()
          }}
        >
          {busy ? 'Processing…' : confirmLabel}
        </Button>
      </div>
    </Modal>
  )
}

export function AppearanceButton({
  appearance,
  onToggle,
  labelled = false,
}: {
  appearance: Appearance
  onToggle: () => void
  labelled?: boolean
}) {
  const nextLabel = appearance === 'dark' ? 'Switch to light appearance' : 'Switch to dark appearance'
  return (
    <Button
      variant="quiet"
      className={labelled ? '' : 'icon-button'}
      aria-label={nextLabel}
      onClick={onToggle}
      title={nextLabel}
    >
      {appearance === 'dark' ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
      {labelled && <span>{appearance === 'dark' ? 'Light' : 'Dark'}</span>}
    </Button>
  )
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <div className="sv-empty">
      <strong>{title}</strong>
      <p className="muted">{description}</p>
      {action && <div className="sv-empty-action">{action}</div>}
    </div>
  )
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="sv-skeleton-group" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <span className="skeleton" key={i} />
      ))}
    </div>
  )
}
