import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'

export { AppearanceButton, ConfirmDialog, EmptyState, Field, Message, Modal, ModalClose, ProductMark, CompanyWordmark, SkeletonRows, Status, Tooltip, type Tone } from './design/primitives'

export function Button({ className = '', variant = 'secondary', size = 'default', ...props }: ComponentProps<'button'> & {
  variant?: 'primary' | 'secondary' | 'quiet' | 'danger'
  size?: 'default' | 'compact'
}) {
  return (
    <button
      type="button"
      {...props}
      className={`sv-button sv-button--${variant}${size === 'compact' ? ' sv-button--compact' : ''} ui-button ${className}`.trim()}
    />
  )
}

export function Input({ label, id, ...props }: ComponentProps<'input'> & { label: string; id: string }) {
  return (
    <label htmlFor={id} className="sv-field">
      <span>{label}</span>
      <input {...props} id={id} className="ui-input" />
    </label>
  )
}

export function PreferencesDialog({ trigger, children }: { trigger: ReactNode; children: ReactNode }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="sv-overlay dialog-overlay" />
        <Dialog.Content className="sv-dialog dialog-panel">
          <Dialog.Title>Display preferences</Dialog.Title>
          <Dialog.Description>Changes apply to this browser.</Dialog.Description>
          <Dialog.Close asChild>
            <button type="button" className="sv-button sv-button--quiet icon-button dialog-close" aria-label="Close preferences">
              <X size={20} aria-hidden="true" />
            </button>
          </Dialog.Close>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
