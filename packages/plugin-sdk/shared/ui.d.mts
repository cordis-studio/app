import type { ComponentType, ReactElement, ReactNode } from 'react'

export declare const Button: ComponentType<React.ComponentPropsWithoutRef<'button'> & {
  variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link'
  size?: 'default' | 'sm' | 'lg' | 'icon'
}>

/** Displays a bounded identity PNG data URL. Other sources never trigger a request.
 * The component performs no profile fetching; supply a status label for accessible state. */
export declare const Avatar: ComponentType<Omit<React.ComponentPropsWithoutRef<'span'>, 'children'> & {
  src?: string | null
  name?: string | null
  kind?: 'user' | 'service'
  status?: { label: string; tone?: 'neutral' | 'success' | 'warning' | 'error' } | null
}>

export declare const Select: ComponentType<Omit<React.ComponentPropsWithoutRef<'select'>, 'onChange'> & {
  icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
  onValueChange?(value: string): void
  onChange?(event: { target: { value: string }; currentTarget: { value: string } }): void
}>

export declare const ToolbarButton: ComponentType<React.ComponentPropsWithRef<'button'> & {
  label: string
  icon: ComponentType<{ className?: string; size?: number; strokeWidth?: number; 'aria-hidden'?: boolean }>
}>

export declare const ToolbarSearch: ComponentType<{ label: string; value: string; placeholder?: string;
  disabled?: boolean; maxLength?: number; queryParam?: string | null; filters?: ReactNode; filterActive?: boolean;
  ref?: React.Ref<HTMLButtonElement>; onChange(value: string): void }> & { readonly supportsFilters: true }
export declare const SearchField: ComponentType<{ label: string; value: string; placeholder?: string; className?: string;
  disabled?: boolean; maxLength?: number; ref?: React.Ref<HTMLInputElement>; onChange(value: string): void;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement> }>
export declare const Switch: ComponentType<Omit<React.ComponentPropsWithRef<'button'>, 'onChange'> & {
  checked: boolean; onCheckedChange?(checked: boolean): void }>
export declare const RadioButtons: ComponentType<Omit<React.ComponentPropsWithoutRef<'div'>, 'onChange'> & {
  value: string; onValueChange?(value: string): void; disabled?: boolean;
  options: readonly { value: string; label: ReactNode; disabled?: boolean }[] }>
export declare const FieldHelp: ComponentType<{ description: string }>

export type PageToolbarItem =
  | { id: string; type: 'breadcrumbs'; label: string; items: readonly BreadcrumbItem[]; currentTag?: 'h1' | 'span';
      currentLabel?: 'page' | 'location'; onNavigate?: React.MouseEventHandler<HTMLAnchorElement> }
  | { id: string; type: 'search'; label: string; value: string; placeholder?: string; disabled?: boolean; queryParam?: string | null;
      filters?: ReactNode; filterActive?: boolean; onChange(value: string): void }
  | { id: string; type: 'select'; label: string; value: string; icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
      options: readonly { value: string; label: ReactNode; disabled?: boolean }[]; disabled?: boolean; onValueChange(value: string): void }
  | { id: string; type: 'action'; label: string; icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
      disabled?: boolean; pressed?: boolean; onClick(): void }
/** Places page-owned structured controls in the host header, with an inline fallback outside a workspace. */
export declare const PageToolbar: ComponentType<{ children?: ReactNode; items?: readonly PageToolbarItem[]; className?: string; align?: 'main' | 'end' }> & {
  readonly supportsStructuredItems: true
}
export declare const PageFormActions: ComponentType<{ formId: string; onCancel?(): void; onReset?(): void;
  dirty?: boolean; pending?: boolean; saveDisabled?: boolean }>
/** A non-blocking page-top progress bar; omit value for an indeterminate load. Unmount when finished. */
export declare const PageProgress: ComponentType<{ label: string; value?: number; max?: number; valueText?: string }>
export interface ResourceCardsProps<Row> {
  rows: readonly Row[]; rowKey(row: Row): string; icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  title(row: Row): ReactNode; details?(row: Row): ReactNode; actions?(row: Row): ReactNode; actionCount?(row: Row): number;
  actionsVisibility?: 'always' | 'hover'; status?(row: Row): { label: string; tone?: 'neutral' | 'success' | 'warning' | 'error' } | null;
  onOpen?(row: Row, source: HTMLElement): void; emptyLabel: string
}
export declare function ResourceCards<Row>(props: ResourceCardsProps<Row>): ReactElement
export declare function usePageFormGuard(options: { dirty: boolean; pending?: boolean;
  onSave?(): Promise<boolean> | boolean }): { attempt(action: () => void): void; dialog: ReactNode }
export type BreadcrumbItem = { id?: string; label: string; ariaLabel?: string; href?: string; onActivate?(event?: React.MouseEvent): void; disabled?: boolean;
  icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>; iconClassName?: string }
export declare const Breadcrumbs: ComponentType<{ label: string; items: readonly BreadcrumbItem[]; className?: string;
  itemClassName?: string; currentTag?: 'h1' | 'span'; currentLabel?: 'page' | 'location';
  currentRef?: React.Ref<HTMLElement>; onNavigate?: React.MouseEventHandler<HTMLAnchorElement>;
  back?: { label: string; disabled?: boolean; onActivate(event?: React.MouseEvent): void } }>
/** Declare the page trail and optional parent action for the host-owned header. */
export declare function useWorkspaceBreadcrumbs(items: readonly BreadcrumbItem[], options?: {
  back?: { label: string; href?: string; disabled?: boolean; onActivate(event?: React.MouseEvent): void }
  root?: { href?: string; disabled?: boolean; onActivate?(event?: React.MouseEvent): void }
}): boolean
export declare function useWorkspaceNavigation(): null | { pathname: string; search: string; hash: string;
  canGoBack: boolean; canGoForward: boolean; navigate(to: string): void; replace(to: string): void; back(): void; forward(): void }

export declare const Tabs: ComponentType<React.ComponentPropsWithoutRef<'div'> & {
  value?: string; defaultValue?: string; onValueChange?(value: string): void; orientation?: 'horizontal' | 'vertical'
}>
export declare const TabsList: ComponentType<React.ComponentPropsWithoutRef<'div'> & { variant?: 'default' | 'line' }>
export declare const TabsTrigger: ComponentType<React.ComponentPropsWithRef<'button'> & {
  value: string
  icon: ComponentType<{ size?: number; strokeWidth?: number; 'aria-hidden'?: boolean }>
}>
export declare const TabsContent: ComponentType<React.ComponentPropsWithoutRef<'div'> & { value: string }>

export type DialogInteractionProps = {
  onOpenAutoFocus?(event: Event): void
  onCloseAutoFocus?(event: Event): void
  onPointerDownOutside?(event: Event): void
  onInteractOutside?(event: Event): void
  onEscapeKeyDown?(event: KeyboardEvent): void
}
export declare const Dialog: ComponentType<{
  children?: ReactNode
  open?: boolean
  defaultOpen?: boolean
  modal?: boolean
  onOpenChange?(open: boolean): void
}>
export declare const DialogTrigger: ComponentType<React.ComponentPropsWithoutRef<'button'> & { asChild?: boolean }>
export declare const DialogClose: typeof DialogTrigger
export declare const DialogTitle: ComponentType<React.ComponentPropsWithoutRef<'h2'> & { asChild?: boolean }>
export declare const DialogContent: ComponentType<React.ComponentPropsWithoutRef<'div'> &
  DialogInteractionProps & { side?: 'right' | 'bottom' }>
export interface DialogPanelProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'title'>, DialogInteractionProps {
  title: ReactNode
  icon?: ReactNode
  description?: ReactNode
  closeLabel: string
  footer?: ReactNode
  side?: 'center' | 'right'
  mobile?: 'dialog' | 'fullscreen'
  closeDisabled?: boolean
  closeOnBackdrop?: boolean
}
export declare const DialogPanel: ComponentType<DialogPanelProps>

export declare const Popover: ComponentType<{ children?: ReactNode; open?: boolean; onOpenChange?(open: boolean): void }>
export declare const PopoverTrigger: ComponentType<React.ComponentPropsWithoutRef<'button'> & { asChild?: boolean }>
export declare const PopoverContent: ComponentType<React.ComponentPropsWithoutRef<'div'> & {
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'right' | 'bottom' | 'left'
  sideOffset?: number
}>

export interface ResourceTableProps<Row> {
  rows: readonly Row[]
  rowKey(row: Row): string
  columns: readonly { id: string; header: ReactNode; render(row: Row): ReactNode }[]
  filter?: { label: string; value: string; onChange(value: string): void }
  pagination?: {
    page: number
    pageSize: number
    total: number
    onPageChange(page: number): void
    previousLabel: string
    nextLabel: string
  }
  pending?: boolean
  emptyLabel: string
}
export declare function ResourceTable<Row>(props: ResourceTableProps<Row>): ReactElement

export type FieldValue = string | number | boolean
export type SchemaFormValue = FieldValue | readonly FieldValue[]
type ScalarFieldType = 'string' | 'number' | 'integer' | 'boolean'
interface FormFieldPresentation {
  title?: string
  description?: string
  readOnly?: boolean
  optionLabels?: readonly string[]
  optionDisabled?: readonly boolean[]
}
interface FormScalarField extends FormFieldPresentation {
  type: ScalarFieldType
  enum?: readonly FieldValue[]
  format?: string
  autoComplete?: string
  placeholder?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
}
interface FormArrayField extends FormFieldPresentation {
  type: 'array'
  items: { type?: ScalarFieldType; enum: readonly FieldValue[] }
}
export type FormField = FormScalarField | FormArrayField
export type SchemaFormProps = {
  schema: { type: 'object'; properties: Readonly<Record<string, FormField>>; required?: readonly string[] }
  value: Readonly<Record<string, SchemaFormValue>>
  onChange(value: Record<string, SchemaFormValue>): void
  onSubmit(value: Record<string, SchemaFormValue>): void | Promise<void>
  id?: string
  fieldIcons?: Readonly<Record<string, ReactNode>>
  pending?: boolean
  error?: ReactNode
} & (
  | { hideDefaultActions: true; submitLabel?: never; onCancel?: never; cancelLabel?: never }
  | ({ hideDefaultActions?: boolean; submitLabel: string } &
    ({ onCancel(): void; cancelLabel: string } | { onCancel?: undefined; cancelLabel?: never }))
)
export declare function SchemaForm(props: SchemaFormProps): ReactElement

export interface TaskProgressProps {
  label: string
  completed?: number
  total?: number
  detail?: ReactNode
}
export declare function TaskProgress(props: TaskProgressProps): ReactElement

export interface StorageItem { id: string; name: string; kind: 'file' | 'directory'; disabled?: boolean }
export type StoragePickerProps = {
  label: string
  items: readonly StorageItem[]
  selectedId?: string
  emptyLabel: string
  onSelect(id: string): void
} & ({ onOpen(id: string): void; openLabel: string } | { onOpen?: undefined; openLabel?: never })
  & ({ onUp(): void; upLabel: string } | { onUp?: undefined; upLabel?: never })
export declare function StoragePicker(props: StoragePickerProps): ReactElement

export interface ConfirmActionProps {
  label: string
  triggerIcon?: ReactNode
  triggerIconOnly?: boolean
  triggerVariant?: 'default' | 'outline' | 'ghost' | 'destructive'
  confirmVariant?: 'default' | 'outline' | 'ghost' | 'destructive'
  confirmLabel: string
  cancelLabel: string
  closeLabel?: string
  detail?: ReactNode
  pending?: boolean
  error?: ReactNode
  onConfirm(): boolean | void | Promise<boolean | void>
}
export declare function ConfirmAction(props: ConfirmActionProps): ReactElement
export declare function StatusMessage(props: { kind: 'info' | 'success' | 'error'; children?: ReactNode }): ReactElement
