#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverTests, kindFor, moduleFor, priorityFor, selectTests } from './test-selection.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const usage = `按优先级和改动范围选择回归测试。

  npm test -- --module proxy          P0 基础测试 + 代理模块 P1
  npm test -- --changed plugins/device/server.js
  npm run test:p0                     仅运行 P0
  npm run test:p2 -- --module storage 指定模块的非浏览器 P0、P1、P2
  npm run test:browser -- --module storage
  npm run test:catalog                查看各文件的分级与模块
  npm run test:full                   仅在用户明确要求全量时运行全部

选项：--module <名称>、--changed <路径> 可重复；--base <Git 引用>；
--tier <p0|p1|p2>；--browser；--if-ui-changed；--list；--json；--full。`

function parse(args) {
  const result = { modules: [], changed: [], tier: 'p1', kind: 'unit', full: false, list: false, json: false }
  const value = (i, flag) => {
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${flag} 需要一个值`)
    return args[i + 1]
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--module') result.modules.push(value(i++, arg))
    else if (arg === '--changed') result.changed.push(value(i++, arg))
    else if (arg === '--base') result.base = value(i++, arg)
    else if (arg === '--tier') result.tier = value(i++, arg).toLowerCase()
    else if (arg === '--browser') result.kind = 'browser'
    else if (arg === '--if-ui-changed') result.ifUiChanged = true
    else if (arg === '--full') result.full = true
    else if (arg === '--list') result.list = true
    else if (arg === '--json') result.json = true
    else if (arg === '--catalog') result.catalog = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`未知选项：${arg}`)
  }
  if (result.full && (result.modules.length || result.changed.length || result.base || result.kind !== 'unit')) {
    throw new Error('--full 表示完整范围，不能与模块、路径或浏览器筛选一起使用')
  }
  if (result.base && (result.modules.length || result.changed.length)) {
    throw new Error('--base 自动选择变更范围，不能与 --module 或 --changed 一起使用')
  }
  if (result.full) result.kind = 'all'
  return result
}

function normalizePath(path) {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path)
  const name = relative(root, absolute)
  if (!name || name === '..' || name.startsWith('../') || isAbsolute(name)) {
    throw new Error(`变更路径必须位于项目内：${path}`)
  }
  return name.replaceAll('\\', '/')
}

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return result.status === 0 ? result.stdout : null
}

function inferChanges(base) {
  if (git(['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') {
    return { paths: [], warning: '当前目录不是 Git 工作区，无法自动推断变更；请用 --module 或 --changed 指定范围。' }
  }
  const paths = []
  let warning
  if (base) {
    if (base.startsWith('-')) throw new Error('无效的 Git 基准')
    const diff = git(['diff', '--name-only', '-z', base, 'HEAD', '--'])
    if (diff === null) warning = '无法读取 Git 基准差异；请用 --module 或 --changed 指定范围。'
    else paths.push(...diff.split('\0').filter(Boolean))
  }
  for (const args of [['diff', '--name-only', '-z', 'HEAD', '--'], ['ls-files', '--others', '--exclude-standard', '-z']]) {
    const output = git(args)
    if (output !== null) paths.push(...output.split('\0').filter(Boolean))
  }
  return { paths: [...new Set(paths)], warning }
}

function run(files, env) {
  if (!files.length) return 0
  const child = spawnSync(process.execPath, ['--test', '--test-concurrency=2', ...files], {
    cwd: root, env, stdio: 'inherit',
  })
  if (child.error) throw child.error
  return child.status ?? 1
}

function main() {
  const options = parse(process.argv.slice(2))
  if (options.help) { console.log(usage); return 0 }
  const tests = discoverTests(root)
  const kinds = Object.fromEntries(tests.map(path => [path, kindFor(path, readFileSync(join(root, path), 'utf8'))]))
  if (options.catalog) {
    const catalog = tests.map(path => ({ path, module: moduleFor(path), kind: kinds[path], priority: priorityFor(path, kinds[path]) }))
    if (options.json) console.log(JSON.stringify(catalog, null, 2))
    else for (const item of catalog) console.log(`${item.priority.toUpperCase()}  ${item.module.padEnd(12)} ${item.kind.padEnd(7)} ${item.path}`)
    return 0
  }

  let warning
  if (options.changed.length) options.changed = options.changed.map(normalizePath)
  else if (!options.modules.length && !options.full) {
    const inferred = inferChanges(options.base ?? process.env.CORDISS_TEST_BASE)
    options.changed = inferred.paths
    if (options.tier !== 'p0' || options.base) warning = inferred.warning
  }
  const plan = selectTests({ tests, kinds, ...options })
  if (!plan.full && plan.tier === 'p2' && !plan.modules.length) {
    throw new Error('P2 按范围运行；请使用 --module 或 --changed，明确要求全量时使用 --full。')
  }
  if (warning) console.error(warning)
  if (plan.unmatched.length) console.error(`未匹配到定向测试：${plan.unmatched.join('、')}；请按实际影响补选测试。`)
  if (options.json) console.log(JSON.stringify(plan, null, 2))
  else {
    console.log(`测试范围：${plan.full ? '全量（仅限用户明确要求）' : `P0${plan.tier === 'p0' ? '' : `–${plan.tier.toUpperCase()}`}；模块：${plan.modules.join('、') || '仅基础测试'}`}`)
    console.log(`选择 ${plan.tests.length} 个测试文件。`)
    if (options.list) for (const path of plan.tests) console.log(`  ${priorityFor(path, kinds[path]).toUpperCase()} ${path}`)
  }
  if (options.list || options.json) return 0
  if (!plan.tests.length) {
    console.log('没有匹配的测试；可用 --module 或 --changed 指定范围。')
    return 0
  }
  const browser = plan.tests.filter(path => kinds[path] === 'browser')
  const unit = plan.tests.filter(path => kinds[path] === 'unit')
  const env = { ...process.env }
  // A nested Node test invocation must start its own runner, not inherit the
  // parent runner's internal child-process protocol.
  delete env.NODE_TEST_CONTEXT
  if (browser.length) {
    const webRoot = resolve(env.CORDISS_TEST_WEB_ROOT ?? join(root, 'dist'))
    if (!existsSync(join(webRoot, 'index.html'))) {
      throw new Error('浏览器测试需要已构建的页面；请设置 CORDISS_TEST_WEB_ROOT 指向构建目录。')
    }
    if (!env.CORDISS_TEST_WEB_ROOT) console.error('浏览器测试使用现有 dist，请确认它包含本次修改；也可设置 CORDISS_TEST_WEB_ROOT。')
    env.CORDISS_TEST_WEB_ROOT = webRoot
    env.CORDISS_TOOLBAR_TEST_WEB_ROOT ??= webRoot
  }
  const unitStatus = run(unit, env)
  const browserStatus = run(browser, env)
  return unitStatus || browserStatus ? 1 : 0
}

try { process.exitCode = main() }
catch (error) { console.error(error.message); process.exitCode = 2 }
