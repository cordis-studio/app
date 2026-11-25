import type { ComponentType, ComponentPropsWithoutRef } from 'react'
import type * as ui from './ui.d.mts'

export declare function createSharedUi(dependencies: {
  Button: typeof ui.Button
  Select?: typeof ui.Select
  Dialog?: typeof ui.Dialog
  DialogPanel?: typeof ui.DialogPanel
  DialogTrigger?: typeof ui.DialogTrigger
  Input?: ComponentType<ComponentPropsWithoutRef<'input'>> | 'input'
}): Readonly<Pick<typeof ui, 'Avatar' | 'ResourceTable' | 'SchemaForm' | 'TaskProgress' | 'StoragePicker' | 'StatusMessage' | 'ConfirmAction'>>
