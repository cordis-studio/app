import { createSharedUi } from '../../shared/create-ui.mjs'
import '../../shared/ui.css'

export function Button({ variant, children, ...props }) {
  return <button data-host-button="" data-variant={variant} {...props}>{children}</button>
}
export const { Avatar, ResourceTable, SchemaForm, ConfirmAction, StatusMessage, StoragePicker, TaskProgress } = createSharedUi({ Button })
