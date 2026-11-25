import { createSharedUi } from '@cordiss/plugin-sdk/host/ui'
import '@cordiss/plugin-sdk/host/ui.css'
import { Button } from './components/ui/button.jsx'
import { Dialog, DialogPanel, DialogTrigger } from './components/ui/dialog.jsx'
import { Select } from './components/ui/select.jsx'
import { FieldHelp } from './components/FieldHelp.jsx'

export { Button }
export { Select }
export { ToolbarButton } from './components/ToolbarButton.jsx'
export { ToolbarSearch } from './components/ToolbarSearch.jsx'
export { SearchField } from './components/SearchField.jsx'
export { Switch } from './components/ui/switch.jsx'
export { RadioButtons } from './components/ui/radio-buttons.jsx'
export { FieldHelp }
export { PageFormActions } from './components/PageFormActions.jsx'
export { PageProgress } from './components/PageProgress.jsx'
export { ResourceCards } from './components/ResourceCards.jsx'
export { usePageFormGuard } from './components/usePageFormGuard.jsx'
export { Dialog, DialogPanel, DialogTrigger }
export { DialogContent, DialogTitle, DialogClose } from './components/ui/dialog.jsx'
export { Popover, PopoverAnchor, PopoverTrigger, PopoverContent } from './components/ui/popover.jsx'
export { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs.jsx'
export { Notification } from './components/Notification.jsx'
export { PageToolbar } from './workspace-toolbar.js'
export { Breadcrumbs, useWorkspaceBreadcrumbs } from './components/WorkspaceBreadcrumbs.jsx'
export { useWorkspaceRouteNavigation as useWorkspaceNavigation } from './use-workspace-navigation.js'
export const { Avatar, ResourceTable, SchemaForm, TaskProgress, StoragePicker, StatusMessage, ConfirmAction } =
  createSharedUi({ Button, Select, Dialog, DialogPanel, DialogTrigger, FieldHelp })
