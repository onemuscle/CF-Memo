#!/usr/bin/env node
/**
 * cfm — Claude Code (とあなた) が VITALOG のデータベースを読み書きするためのコマンド
 *
 *   npm run cfm -- context              今の状態のまとめ (Claude Code がセッション開始時に読む)
 *   npm run cfm -- add strength_sets date=2026-11-17 movement="Back Squat" weight_kg=120 reps=5
 *   npm run cfm -- batch items.json     複数件をまとめて登録 (全部成功か全部失敗)
 *   npm run cfm -- list sleep_logs --from 2026-11-01
 *   npm run cfm -- update <entity> <id> key=value ...
 *   npm run cfm -- delete <entity> <id> --yes   (ゴミ箱へ。戻せる)
 *   npm run cfm -- schema [entity]      記録できる項目の一覧
 *   npm run cfm -- summary --period week [--date YYYY-MM-DD]
 *   npm run cfm -- report-save --period week --from ... --to ... --title "..." --file report.md
 *   npm run cfm -- profile [get | set <key> <value>]
 *   npm run cfm -- export [--out backups/xxx.json]
 *   npm run cfm -- import <file> [--dry-run]
 *   npm run cfm -- meta | doctor
 *
 * 接続先とトークン: 環境変数 CFM_URL / CFM_TOKEN、または .cfm.json ({"url": "...", "token": "..."})。
 * .cfm.json は .gitignore 済み。トークンを含むので絶対にコミットしない。
 * 日付は日本時間 (CFM_TZ で変更可) で解釈する。
 */
process.env.TZ = process.env.CFM_TZ ?? 'Asia/Tokyo'

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { addDays, periodSummary, todayISO, weekStart, type Bundle } from '../shared/analytics.ts'
import { ENTITIES, entity, type EntityDef } from '../shared/schema.ts'
import { validate } from '../shared/validate.ts'
import { convertLegacy, LEGACY_FORMAT } from '../shared/legacy.ts'
import { runImport } from '../shared/importer.ts'
import { buildContext, summaryMd } from '../shared/context.ts'

// ---------- 接続 ----------

interface Conf {
  url: string
  token?: string
  accessId?: string
  accessSecret?: string
}

function conf(): Conf {
  let file: Partial<Conf> = {}
  const p = new URL('../.cfm.json', import.meta.url)
  if (existsSync(p)) file = JSON.parse(readFileSync(p, 'utf8'))
  const url = (process.env.CFM_URL ?? file.url ?? '').replace(/\/$/, '')
  if (!url) die('接続先が未設定です。CFM_URL を設定するか、.cfm.json に {"url": "https://..."} を書いてください (docs/05-claude-integration.md)')
  return {
    url,
    token: process.env.CFM_TOKEN ?? file.token,
    accessId: process.env.CF_ACCESS_CLIENT_ID ?? file.accessId,
    accessSecret: process.env.CF_ACCESS_CLIENT_SECRET ?? file.accessSecret,
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const c = conf()
  const headers: Record<string, string> = { 'User-Agent': 'cfm-cli' }
  // トークン未設定なら付けない (クラウド環境ではプロキシが Authorization を付与する)
  if (c.token) headers.Authorization = `Bearer ${c.token}`
  if (c.accessId && c.accessSecret) {
    headers['CF-Access-Client-Id'] = c.accessId
    headers['CF-Access-Client-Secret'] = c.accessSecret
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(c.url + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await res.text()
  let json: unknown
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    die(`サーバーの応答が JSON ではありません (HTTP ${res.status})。Cloudflare Access のログイン画面に止められている可能性: docs/05-claude-integration.md`)
  }
  if (!res.ok) {
    const j = json as { error?: string; details?: unknown; errors?: unknown }
    die(`HTTP ${res.status}: ${j?.error ?? text}\n${j?.details || j?.errors ? JSON.stringify(j.details ?? j.errors, null, 2) : ''}`)
  }
  return json as T
}

function die(msg: string): never {
  console.error(`✖ ${msg}`)
  process.exit(1)
}

// ---------- 引数 ----------

function parseArgs(argv: string[]) {
  const pos: string[] = []
  const flags: Record<string, string | true> = {}
  const kv: Record<string, unknown> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=')
      if (v !== undefined) flags[k] = v
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && !argv[i + 1].includes('=')) flags[k] = argv[++i]
      else flags[k] = true
    } else if (/^[a-z_0-9]+=/.test(a)) {
      const idx = a.indexOf('=')
      const k = a.slice(0, idx)
      const raw = a.slice(idx + 1)
      kv[k] = raw === '' ? null : /^[[{]/.test(raw) ? JSON.parse(raw) : raw
    } else pos.push(a)
  }
  return { pos, flags, kv }
}

function needEntity(name: string | undefined): EntityDef {
  const d = name ? entity(name) : undefined
  if (!d) die(`記録の種類を指定してください: ${Object.keys(ENTITIES).join(', ')}`)
  return d
}

// ---------- context ----------

async function context(days: number) {
  const today = todayISO()
  const b = await call<Bundle>('GET', `/api/bundle?from=${addDays(today, -400)}&reports=1`)
  console.log(buildContext(b, today, days))
}

// ---------- main ----------

const [cmd, ...rest] = process.argv.slice(2)
const { pos, flags, kv } = parseArgs(rest)

switch (cmd) {
  case 'context':
    await context(Number(flags.days ?? 28))
    break
  case 'schema': {
    const list = pos[0] ? [needEntity(pos[0])] : (Object.values(ENTITIES) as unknown as EntityDef[])
    for (const d of list) {
      console.log(`\n## ${d.name} (${d.label})${d.uniqueBy ? ` — ${d.uniqueBy.join('+')} が同じなら既存の行に追記` : ''}`)
      for (const f of d.fields) {
        if (f.computed) continue
        const extra = f.type === 'enum' ? ` [${f.options!.map(o => `${o[0]}=${o[1]}`).join(', ')}]` : f.min != null || f.max != null ? ` (${f.min ?? ''}〜${f.max ?? ''})` : ''
        console.log(`- ${f.name}: ${f.type}${f.required ? ' 必須' : ''}${f.unit ? ` [${f.unit}]` : ''} — ${f.label}${extra}`)
      }
    }
    break
  }
  case 'add': {
    const d = needEntity(pos[0])
    const v = validate(d.name as never, kv)
    if (!v.ok) die(`入力エラー:\n${v.errors.join('\n')}`)
    if (flags['dry-run']) {
      console.log(JSON.stringify(v.values, null, 2))
      break
    }
    const r = await call<{ row: Record<string, unknown>; status: string }>('POST', `/api/e/${d.name}`, { ...kv, id: kv.id ?? crypto.randomUUID() })
    console.log(`✔ ${r.status === 'merged' ? '既存の行に追記' : r.status === 'unchanged' ? '登録済み (変更なし)' : '登録'}: ${d.label} id=${r.row.id}`)
    console.log(JSON.stringify(r.row))
    break
  }
  case 'batch': {
    const src = pos[0] === '-' || !pos[0] ? readFileSync(0, 'utf8') : readFileSync(pos[0], 'utf8')
    const j = JSON.parse(src) as { items: { entity: string; data: Record<string, unknown> }[] }
    const items = (Array.isArray(j) ? j : j.items).map(it => ({ ...it, data: { ...it.data, id: it.data.id ?? crypto.randomUUID() } }))
    const errs = items.flatMap((it, i) => {
      if (!entity(it.entity)) return [`#${i} 不明な種類 ${it.entity}`]
      const v = validate(it.entity as never, it.data)
      return v.ok ? [] : v.errors.map(e => `#${i} ${it.entity}: ${e}`)
    })
    if (errs.length) die(`入力エラー (何も保存していません):\n${errs.join('\n')}`)
    if (flags['dry-run']) {
      console.log(`検証OK: ${items.length}件 (未保存)`)
      break
    }
    const r = await call<{ results: { entity: string; status: string; row: { id: string } }[] }>('POST', '/api/batch', { items })
    for (const x of r.results) console.log(`✔ ${x.entity} ${x.status} id=${x.row.id}`)
    break
  }
  case 'list': {
    const d = needEntity(pos[0])
    const q = new URLSearchParams()
    for (const k of ['from', 'to', 'limit', 'deleted']) if (typeof flags[k] === 'string') q.set(k, flags[k] as string)
    for (const [k, v] of Object.entries(kv)) q.set(k, String(v))
    const r = await call<{ rows: Record<string, unknown>[] }>('GET', `/api/e/${d.name}?${q}`)
    for (const row of r.rows) console.log(JSON.stringify(Object.fromEntries(Object.entries(row).filter(([, v]) => v != null))))
    console.error(`(${r.rows.length}件)`)
    break
  }
  case 'update': {
    const d = needEntity(pos[0])
    if (!pos[1]) die('id を指定してください')
    const v = validate(d.name as never, kv, { partial: true })
    if (!v.ok) die(`入力エラー:\n${v.errors.join('\n')}`)
    const r = await call<{ row: unknown }>('PATCH', `/api/e/${d.name}/${pos[1]}`, kv)
    console.log('✔ 更新', JSON.stringify(r.row))
    break
  }
  case 'delete': {
    const d = needEntity(pos[0])
    if (!pos[1]) die('id を指定してください')
    if (!flags.yes) die('削除にはユーザーの確認が必要です。確認済みなら --yes を付けてください (ゴミ箱に移るだけで、あとから戻せます)')
    await call('DELETE', `/api/e/${d.name}/${pos[1]}`)
    console.log('✔ ゴミ箱に移動しました (restore で戻せます)')
    break
  }
  case 'restore': {
    const d = needEntity(pos[0])
    await call('POST', `/api/e/${d.name}/${pos[1]}/restore`)
    console.log('✔ 元に戻しました')
    break
  }
  case 'summary': {
    const date = (flags.date as string) ?? todayISO()
    const period = (flags.period as string) ?? 'week'
    let from: string
    let to: string
    if (period === 'week') {
      from = weekStart(date)
      to = addDays(from, 6)
    } else if (period === 'month') {
      from = date.slice(0, 8) + '01'
      const [y, m] = date.split('-').map(Number)
      to = `${date.slice(0, 8)}${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`
    } else if (period === 'year') {
      from = date.slice(0, 4) + '-01-01'
      to = date.slice(0, 4) + '-12-31'
    } else {
      from = flags.from as string
      to = (flags.to as string) ?? date
    }
    const b = await call<Bundle>('GET', `/api/bundle?from=${addDays(from, -400)}&to=${to}`)
    const s = periodSummary(b, from, to)
    console.log(`# ${from}〜${to}\n${summaryMd(s)}\n\n(JSON)\n${JSON.stringify(s)}`)
    break
  }
  case 'report-save': {
    for (const k of ['period', 'from', 'to', 'title', 'file']) if (typeof flags[k] !== 'string') die(`--${k} が必要です`)
    const body = readFileSync(flags.file as string, 'utf8')
    const r = await call<{ row: { id: string } }>('POST', '/api/e/reports', {
      id: crypto.randomUUID(),
      period: flags.period,
      start_date: flags.from,
      end_date: flags.to,
      title: flags.title,
      body_md: body,
      source: 'agent',
    })
    console.log(`✔ レポートを保存しました id=${r.row.id} (Webアプリの 分析 → レポート で見られます)`)
    break
  }
  case 'profile': {
    if (pos[0] === 'set') {
      if (!pos[1] || pos[2] === undefined) die('使い方: profile set <key> <value>')
      await call('PUT', `/api/profile/${pos[1]}`, { value: pos.slice(2).join(' ') })
      console.log(`✔ profile.${pos[1]} を保存`)
    } else {
      const r = await call<{ profile: Record<string, unknown> }>('GET', '/api/profile')
      console.log(JSON.stringify(r.profile, null, 2))
    }
    break
  }
  case 'export': {
    const c = conf()
    const headers: Record<string, string> = {}
    if (c.token) headers.Authorization = `Bearer ${c.token}`
    const res = await fetch(`${c.url}/api/export`, { headers })
    if (!res.ok) die(`HTTP ${res.status}`)
    const text = await res.text()
    const out = (flags.out as string) ?? `backups/cf-memo-backup-${todayISO()}.json`
    mkdirSync(out.split('/').slice(0, -1).join('/') || '.', { recursive: true })
    writeFileSync(out, text)
    console.log(`✔ ${out} (${Math.round(text.length / 1024)}KB) — backups/ は .gitignore 済み。健康データなのでコミットしないこと`)
    break
  }
  case 'import': {
    if (!pos[0]) die('ファイルを指定してください')
    const j = JSON.parse(readFileSync(pos[0], 'utf8'))
    const payload = j.format === LEGACY_FORMAT ? (() => {
      const c = convertLegacy(j)
      console.log(c.summary.join('\n'))
      return { tables: c.tables, attachments: c.attachments }
    })() : { tables: j.tables, profile: j.profile, attachments: j.attachments }
    const r = await runImport(payload, (p, body) => call('POST', p, body), { dryRun: !!flags['dry-run'], onProgress: (d, t) => process.stderr.write(`\r${d}/${t}`) })
    console.log(`\n${flags['dry-run'] ? '【確認のみ】' : ''}追加 ${r.inserted} / 更新 ${r.updated} / 変更なし ${r.skipped} / 写真 ${r.attachments} / エラー ${r.errors.length}`)
    for (const e of r.errors.slice(0, 20)) console.log(`  ${e}`)
    break
  }
  case 'meta':
    console.log(JSON.stringify(await call('GET', '/api/meta'), null, 2))
    break
  case 'doctor': {
    const c = conf()
    console.log(`接続先: ${c.url}`)
    console.log(`トークン: ${c.token ? '設定あり' : '未設定 (プロキシ注入を想定)'}`)
    const h = await fetch(`${c.url}/api/health`).then(r => r.status).catch(e => `接続失敗 ${e.message}`)
    console.log(`稼働確認 /api/health: ${h}`)
    const me = await call<{ actor: string; kind: string }>('GET', '/api/me')
    console.log(`認証: OK (${me.kind}/${me.actor})`)
    break
  }
  default:
    console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*?/, '').replace(/^ \* ?/gm, ''))
}
