import React, { useId, useState } from 'react'
import { AlignJustify, Check, Languages, LayoutGrid, MoveHorizontal, Palette, PanelLeftOpen, TextCursorInput, Type } from 'lucide-react'
import { readFileViewPreference, saveFileViewPreference } from '@personal-platform/storage/file-view-preference'
import { SettingsRow } from './components/SettingsRow.jsx'
import { Button, Select } from './shared-ui.jsx'
import { useTranslation } from './i18n.js'
import HealthSettings from './components/HealthSettings.jsx'
import NotificationSettingsPage from './components/NotificationSettingsPage.jsx'
import { navigationIsPinned, navigationPinChange } from './activity-navigation.js'

const themes = ['blue', 'green', 'purple', 'pink', 'gray', 'sand']
const fonts = ['system', 'sans', 'serif', 'mono']
const fontSizes = ['small', 'normal', 'large', 'extra-large']
const languages = [
  { id: 'zh-CN', label: '简体中文', lang: 'zh-CN' },
  { id: 'en', label: 'English', lang: 'en' },
]

function ThemePreview({ theme }) {
  return <span className="settings-theme-preview" data-preview-theme={theme} aria-hidden="true">
    <span className="settings-preview-rail"><i /><i /><i /><i /></span>
    <span className="settings-preview-sidebar"><i /><i /><i /><i /></span>
    <span className="settings-preview-workspace">
      <span className="settings-preview-toolbar"><i /><i /></span>
      <span className="settings-preview-content"><i /><i /><i /></span>
    </span>
  </span>
}

function ThemeChoice({ label, options, value, onChange }) {
  const groupId = useId()
  return (
    <SettingsRow label={label} icon={Palette} labelId={groupId} layout="stacked">
      <div className="settings-choices" role="radiogroup" aria-labelledby={groupId}>
        {options.map(({ id, label: optionLabel }) => (
          <label className="settings-choice" key={id}>
            <input
              className="settings-choice-radio"
              type="radio"
              name={groupId}
              value={id}
              checked={value === id}
              onChange={() => onChange(id)}
            />
            <ThemePreview theme={id} />
            <span className="settings-choice-label">
              <span>{optionLabel}</span>
              <Check className="settings-choice-check" aria-hidden="true" size={16} />
            </span>
          </label>
        ))}
      </div>
    </SettingsRow>
  )
}

export default function SettingsPage({
  section,
  defaultListOpen,
  listWidth,
  listWidthMin,
  listWidthMax,
  onDefaultListOpenChange,
  onListWidthChange,
  canManageServices,
  canManageNotices,
  canManageAlerts,
  accountAppearance,
  destinations = [],
}) {
  const { locale, t, formatNumber } = useTranslation()
  const { appearance, ready, failed, update, retry } = accountAppearance
  const [fileView, selectFileView] = useState(readFileViewPreference)
  const widthId = useId()
  const languageId = useId()
  const openId = useId()
  const fileViewId = useId()
  const densityId = useId()
  const fontId = useId()
  const fontSizeId = useId()
  const navigationId = useId()

  if (section === 'notifications') return <NotificationSettingsPage canManage={canManageNotices} canManageAlerts={canManageAlerts} />

  return (
    <div className="settings-panel">
      {section === 'appearance' ? (
        <>
          {failed && <div className="settings-preference-error"><span role="alert">{t(failed === 'load' ? 'settings.appearanceLoadError' : 'settings.appearanceSaveError')}</span>
            {failed === 'load' && <Button type="button" variant="outline" size="sm" onClick={retry}>{t('dashboard.retry')}</Button>}</div>}
          {!ready && !failed && <p role="status">{t('status.loading')}</p>}
          {ready && <><ThemeChoice
            label={t('settings.theme')}
            options={themes.map(id => ({ id, label: t(`settings.theme.${id}`) }))}
            value={appearance.theme}
            onChange={value => update({ theme: value })}
          />
          <SettingsRow label={t('settings.font')} icon={Type} htmlFor={fontId}>
            <Select className="settings-language" icon={Type} id={fontId} value={appearance.font}
              onChange={event => update({ font: event.currentTarget.value })}>
              {fonts.map(id => <option key={id} value={id}>{t(`settings.font.${id}`)}</option>)}
            </Select>
          </SettingsRow>
          <SettingsRow label={t('settings.fontSize')} icon={TextCursorInput} htmlFor={fontSizeId}>
            <Select className="settings-language" icon={TextCursorInput} id={fontSizeId} value={appearance.fontSize}
              onChange={event => update({ fontSize: event.currentTarget.value })}>
              {fontSizes.map(id => <option key={id} value={id}>{t(`settings.fontSize.${id}`)}</option>)}
            </Select>
          </SettingsRow>
          <SettingsRow label={t('settings.language')} icon={Languages} htmlFor={languageId}>
            <Select className="settings-language" data-select-icon="language" id={languageId} value={locale} onChange={event => update({ locale: event.target.value })}>
              {languages.map(({ id, label, lang }) => <option key={id} value={id} lang={lang}>{label}</option>)}
            </Select>
          </SettingsRow>
          <SettingsRow label={t('settings.tableDensity')} icon={AlignJustify} htmlFor={densityId}>
            <Select className="settings-language" id={densityId} value={appearance.tableDensity}
              onChange={event => update({ tableDensity: event.currentTarget.value })}>
              <option value="standard">{t('settings.tableDensityStandard')}</option>
              <option value="compact">{t('settings.tableDensityCompact')}</option>
            </Select>
          </SettingsRow>
          <SettingsRow label={t('settings.defaultListOpen')} icon={PanelLeftOpen} htmlFor={openId}>
            <span className="settings-toggle-control">
              <input id={openId} className="settings-toggle" type="checkbox" checked={defaultListOpen}
                onChange={event => onDefaultListOpenChange(event.currentTarget.checked)} />
              <span aria-hidden="true" className="settings-toggle-track" />
            </span>
          </SettingsRow>
          <SettingsRow label={t('settings.listWidth')} icon={MoveHorizontal} htmlFor={widthId} layout="inline" stackOnNarrow>
            <div className="settings-width">
              <input id={widthId} type="range" min={listWidthMin} max={listWidthMax} step={1} value={listWidth}
                onChange={event => onListWidthChange(event.currentTarget.valueAsNumber)} />
              <output aria-live="off" htmlFor={widthId}>{t('settings.listWidthPixels', { width: formatNumber(listWidth) })}</output>
            </div>
          </SettingsRow>
          <SettingsRow label={t('settings.mainNavigation')} icon={LayoutGrid} labelId={navigationId} layout="stacked">
            <div className="settings-navigation-choices" role="group" aria-labelledby={navigationId}>
              {destinations.map(entry => {
                const Icon = entry.icon
                return <label className="settings-navigation-choice" key={entry.href}>
                  {Icon && <Icon size={18} aria-hidden="true" />}
                  <span>{entry.label}</span>
                  <input type="checkbox" checked={navigationIsPinned(entry.href, appearance)}
                    onChange={event => update(navigationPinChange(appearance, entry.href, event.currentTarget.checked))} />
                </label>
              })}
            </div>
          </SettingsRow></>}
        </>
      ) : (
        <>
          <SettingsRow label={t('settings.fileView')} icon={LayoutGrid} htmlFor={fileViewId}>
            <Select className="settings-language" data-select-icon="layout" id={fileViewId} value={fileView} onChange={event => {
              saveFileViewPreference(event.currentTarget.value)
              selectFileView(event.currentTarget.value)
            }}>
              <option value="grid">{t('settings.fileViewGrid')}</option>
              <option value="list">{t('settings.fileViewList')}</option>
            </Select>
          </SettingsRow>
          {canManageServices && <HealthSettings />}
        </>
      )}
    </div>
  )
}
