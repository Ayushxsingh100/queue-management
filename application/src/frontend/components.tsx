import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'

// Selected shadcn/ui component patterns, adapted to the foundation tokens.
export function Button({ className = '', ...props }: ComponentProps<'button'>) {
  return <button {...props} className={'ui-button ' + className} />
}

export function Input({ label, id, ...props }: ComponentProps<'input'> & { label: string; id: string }) {
  return (
    <label htmlFor={id} className="grid gap-1.5 text-sm font-medium">
      {label}
      <input {...props} id={id} className="ui-input" />
    </label>
  )
}

export function PreferencesDialog({ trigger, children }: { trigger: ReactNode; children: ReactNode }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-panel">
          <Dialog.Title className="text-xl font-semibold tracking-tight">Display preferences</Dialog.Title>
          <Dialog.Description className="muted mt-1 text-sm">Changes apply to this browser.</Dialog.Description>
          <Dialog.Close asChild>
            <button className="icon-button dialog-close" aria-label="Close preferences"><X size={20} /></button>
          </Dialog.Close>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
