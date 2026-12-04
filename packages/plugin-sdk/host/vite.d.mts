import type { Plugin, UserConfig } from 'vite'
export declare function sharedPluginRuntime(options: { hostUi: string; hostHtml?: string }): Plugin
export declare function cordissBrowserBuild(options: { entry: string; outDir?: string }): UserConfig
