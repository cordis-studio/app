import React from '@cordiss/plugin-sdk/react'
import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import * as ui from '@cordiss/plugin-sdk/ui'
import { createProxyServicesPage, proxyServicesMessages } from './browser.jsx'
import { createProxySubscriptionPages } from './browser-subscriptions.jsx'
import { ProxyIcon, Rss, Users, Link, Layers, Server, Activity, Rules, Logs, Settings } from './icons.jsx'

export default defineBrowserPlugin({
  name: 'proxy-services',
  inject: ['platformBrowser', 'platformI18n'],
  messages: proxyServicesMessages,
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    const SelectionContext = React.createContext(null)
    const options = { React, ui, useTranslation: () => useBrowserI18n(scope), SelectionContext }
    const Controller = createProxyServicesPage(options)
    const { Upstreams, Sharing, Subscriptions, NodeGroups, Aggregates } = createProxySubscriptionPages(options)
    const label = key => ({ key, fallback: proxyServicesMessages['zh-CN'][key] })
    const read = ['device:read']
    const manage = [...read, 'plugins:develop']
    function Redirect({ view }) {
      const navigation = ui.useWorkspaceNavigation?.()
      React.useEffect(() => {
        if (navigation) navigation.replace('/app/plugins/proxy-services/' + view)
        else window.location.replace('#/app/plugins/proxy-services/' + view)
      }, [view, navigation?.pathname])
      return null
    }
    function Container({ children }) {
      const [selected, setSelected] = React.useState(() => {
        try { return sessionStorage.getItem('cordiss.proxy.controller') || undefined } catch { return undefined }
      })
      function select(value) {
        setSelected(value)
        try { sessionStorage.setItem('cordiss.proxy.controller', value) } catch { /* current view still updates */ }
      }
      return <SelectionContext.Provider value={{ selected, select }}>{children ?? <Redirect view="overview" />}<Controller.GlobalActions /></SelectionContext.Provider>
    }
    const controllerView = view => function ControllerView() { return <Controller view={view} /> }
    const sourceView = view => function SourceView() { return <Upstreams view={view} /> }
    ctx.platformBrowser.container({ id: 'main', path: '', title: label('title'), icon: ProxyIcon, component: Container, permissions: read })
    ctx.platformBrowser.menu({ id: 'main', label: label('title'), icon: ProxyIcon, route: 'main' })
    for (const [id, key, Icon, component, permissions] of [
      ['overview', 'overview', Activity, controllerView('overview'), read],
      ['groups', 'groups', Layers, controllerView('groups'), read],
      ['nodes', 'nodes', Server, controllerView('nodes'), read],
      ['connections', 'connections', Activity, controllerView('connections'), read],
      ['rules', 'rules', Rules, controllerView('rules'), read],
      ['logs', 'logs', Logs, controllerView('logs'), read],
      ['runtime', 'runtime', Settings, controllerView('runtime'), read],
      ['upstreams', 'upstreams', Rss, sourceView('upstreams'), manage],
      ['aggregate', 'aggregateNodes', Layers, Aggregates, manage],
      ['node-groups', 'nodeGroups', Layers, NodeGroups, manage],
      ['sharing', 'sharing', Users, Sharing, manage],
      ['subscriptions', 'subscriptions', Link, Subscriptions, read],
    ]) {
      ctx.platformBrowser.route({ id, path: id, title: label(key), icon: Icon, component, permissions })
      if (id !== 'groups') ctx.platformBrowser.menu({ id, route: id, parent: 'main', label: label(key), icon: Icon,
        group: label(['upstreams', 'aggregate', 'node-groups', 'sharing', 'subscriptions'].includes(id) ? 'navSources' : 'navRuntime'),
        ...(id === 'overview' && { isDefault: true }) })
    }
    ctx.platformBrowser.route({ id: 'controller', path: 'controller', title: label('groups'), icon: Layers,
      component: () => <Redirect view="groups" />, permissions: read })
  },
})
