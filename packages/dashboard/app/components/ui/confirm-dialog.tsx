import { useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './dialog'
import { Button, type ButtonProps } from './button'

interface ConfirmDialogProps {
  title: string
  description: string
  confirmLabel: string
  confirmVariant?: ButtonProps['variant']
  triggerVariant?: ButtonProps['variant']
  triggerSize?: ButtonProps['size']
  /** The button that opens the dialog. Leave it out and pass `open` to open the dialog from elsewhere, such as a menu item. */
  trigger?: React.ReactNode
  onConfirm: () => void
  disabled?: boolean
  /** Opens the dialog from outside. The dialog then stays open on confirm until the caller closes it. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Why the last confirm failed, shown above the buttons. */
  error?: string
  /** Disables the confirm button while the change runs. */
  busy?: boolean
}

/** Asks before a change. Closes on confirm, unless the caller holds `open`. */
export function ConfirmDialog ({
  title,
  description,
  confirmLabel,
  confirmVariant = 'primary',
  triggerVariant = 'ghost',
  triggerSize = 'sm',
  trigger,
  onConfirm,
  disabled,
  open,
  onOpenChange,
  error,
  busy,
}: ConfirmDialogProps) {
  const [ownOpen, setOwnOpen] = useState(false)
  const controlled = open !== undefined
  const isOpen = controlled ? open : ownOpen
  const setIsOpen = (next: boolean) => {
    if (!controlled) setOwnOpen(next)
    onOpenChange?.(next)
  }

  const handleConfirm = () => {
    onConfirm()
    if (!controlled) setOwnOpen(false)
  }

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      {trigger !== undefined && (
        <Button
          variant={triggerVariant}
          size={triggerSize}
          disabled={disabled}
          onClick={() => setIsOpen(true)}
          className="cursor-pointer"
        >
          {trigger}
        </Button>
      )}
      <DialogContent hideCloseButton className="w-[28rem] max-w-[calc(100vw-2rem)]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="mt-2">{description}</DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="mt-4 text-sm text-[var(--state-failed-fg)]">{error}</p>}
        <DialogFooter className="mt-6 flex justify-end gap-3">
          <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setIsOpen(false)}>
            Cancel
          </Button>
          <Button
            variant={confirmVariant}
            size="sm"
            className="cursor-pointer"
            disabled={busy}
            onClick={handleConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
