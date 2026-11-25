import React, { useState } from 'react'
import { Check, RotateCcw, X } from 'lucide-react'
import { Button } from './ui/button.jsx'
import { Dialog, DialogPanel } from './ui/dialog.jsx'
import { ToolbarButton } from './ToolbarButton.jsx'
import { PageToolbar } from '../workspace-toolbar.js'
import { useTranslation } from '../i18n.js'

// Page-owned state stays in the form; the host places these actions in its header.
export function PageFormActions({ formId, onCancel, onReset, dirty = false, pending = false, saveDisabled = false }) {
  const { t } = useTranslation()
  const [resetOpen, setResetOpen] = useState(false)
  return <>
    <PageToolbar align="end">
      {onReset && <ToolbarButton label={t('form.reset')} icon={RotateCcw} disabled={pending || !dirty} onClick={() => setResetOpen(true)} />}
      {onCancel && <ToolbarButton label={t('management.cancel')} icon={X} disabled={pending} onClick={onCancel} />}
      <ToolbarButton label={t('health.save')} icon={Check} type="submit" form={formId} disabled={pending || saveDisabled} />
    </PageToolbar>
    <Dialog open={resetOpen} onOpenChange={setResetOpen}>
      <DialogPanel title={t('form.resetTitle')} description={t('form.resetDetail')} icon={<RotateCcw />}
        closeLabel={t('management.close')} footer={<>
          <Button type="button" variant="outline" onClick={() => setResetOpen(false)}>{t('management.cancel')}</Button>
          <Button type="button" onClick={() => { onReset?.(); setResetOpen(false) }}>{t('form.reset')}</Button>
        </>} />
    </Dialog>
  </>
}
