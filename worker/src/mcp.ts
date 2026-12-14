import { addDays, periodSummary, weekStart } from '../../shared/analytics.ts'
import { buildContext, summaryMd, todayJST } from '../../shared/context.ts'
import { MOVEMENT_CATALOG, SKILL_CATALOG } from '../../shared/movements.ts'
import { PROFILE_FIELDS } from '../../shared/profile.ts'
import { ENTITIES, entity, type EntityDef } from '../../shared/schema.ts'
import * as store from './store.ts'
import { HttpError, type DbRow } from './store.ts'

/**
 * Claude アプリ用のコネクタ (MCP サーバー)。
 *
 * Claude アプリ (スマホ・PC) の会話から VITALOG を読み書きするための入口。
 * 「スクワット120kgを5回」と話す → Claude が log_records を呼ぶ → DB に保存、という流れ。
 *
 * - 通信方式: MCP の Streamable HTTP (POST に JSON-RPC、応答は JSON)。状態を持たない
 * - 認証: /api/* 共通の認証 (Authorization: Bearer <API_TOKEN>) を通過したリクエストだけがここに来る
 * - 書き込みは既存の検証・変更履歴・論理削除をそのまま使う (store.ts)
 * - 仕様: https://modelcontextprotocol.io/specification/2025-11-25
 */

const SERVER = { name: 'vitalog', title: 'VITALOG', version: '1.0.0' }
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/** 変更履歴に残す名前。Claude Code (CLI) の 'agent' と区別する */
const ACTOR = 'claude-app'
const MAX_ITEMS = 20

const INSTRUCTIONS = `VITALOG は、このユーザー本人の CrossFit・健康の記録です。あなたは専属コーチ兼記録係として使います。

- 会話の最初と、状況を踏まえた助言の前に get_context を1回呼ぶ。今日の日付 (日本時間)・プロフィールと方針・目標・プラン・直近の記録・コンディション・怪我が分かる。
- ユーザーが実施内容・体調・睡眠・食事・体重などを報告したら、確認を挟まずに log_records で保存し、何を保存したかを一言で伝える。聞いていない数値を推測で埋めない (その項目は空にするか、短く聞く)。
- 日付は日本時間。date には today / yesterday / tomorrow も使える。
- 種目名は英語表記 (Back Squat, Clean & Jerk など)。迷ったら describe_records。
- プランの変更 (重量を上げた・マシンが空いていない・時間がない・体調が悪い など) は、plans の該当行を update_record で書き換え、reason に理由を残す。やり終えたら status を done にする。新しいメニューを組んだら plans に log_records。
- 削除はユーザーがはっきり頼んだときだけ。delete_record はゴミ箱に移すだけで、restore_record で戻せる。
- 音声で使われることが多い。返答は短く、数字は聞き取りやすく。
- 評価や予測には根拠 (何件のデータか) を添え、データが無いものをあるように言わない。痛み・しびれ・胸の症状・発熱には受診を勧める。`

// ---------- 道具の定義 ----------

const ENTITY_NAMES = Object.keys(ENTITIES)
const defs = () => Object.values(ENTITIES) as unknown as EntityDef[]

/** 記録の種類と主な項目の早見表 (log_records の説明に入れる。schema.ts から作るので常に最新) */
function overview(): string {
  return defs()
    .map(d => {
      const fields = d.fields
        .filter(f => !f.computed && f.name !== 'source' && (f.primary || f.required))
        .map(f => `${f.name}${f.required ? '*' : ''}${f.type === 'enum' ? `(${f.options!.map(o => o[0]).join('|')})` : f.unit ? `[${f.unit}]` : ''}`)
      return `- ${d.name} (${d.label}${d.uniqueBy ? '・同じ日は1件に追記' : ''}): ${fields.join(', ')}`
    })
    .join('\n')
}

interface Tool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean }
  run: (db: D1Database, args: Record<string, unknown>) => Promise<string>
}

const entityProp = { type: 'string', enum: ENTITY_NAMES, description: '記録の種類' }

const TOOLS: Tool[] = [
  {
    name: 'get_context',
    title: '現状を読む',
    description:
      '今日の日付 (日本時間)、プロフィールと方針、目標と達成率、今日〜7日先のプラン、今日のコンディション目安、負荷、怪我、直近の記録、主要リフトのベスト、記録の抜けをまとめて返す。会話の最初に1回呼ぶ。',
    inputSchema: {
      type: 'object',
      properties: { days: { type: 'integer', minimum: 7, maximum: 90, description: 'まとめる日数 (既定 28)' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (db, args) => {
      const today = todayJST()
      const b = await store.loadBundle(db, { from: addDays(today, -400), reports: true })
      return buildContext(b, today, clampInt(args.days, 7, 90, 28))
    },
  },
  {
    name: 'log_records',
    title: '記録する',
    description: `記録を追加する (1〜${MAX_ITEMS}件。全件成功か全件失敗)。項目名は下の早見表のとおり (* は必須)。date は YYYY-MM-DD か today / yesterday / tomorrow。分からない項目は入れない。詳しい項目は describe_records。\n\n${overview()}`,
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ITEMS,
          items: {
            type: 'object',
            properties: { entity: entityProp, data: { type: 'object', description: '項目名 → 値' } },
            required: ['entity', 'data'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (db, args) => {
      const items = args.items
      if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) throw new HttpError(400, `items は 1〜${MAX_ITEMS} 件の配列にしてください`)
      const today = todayJST()
      const stmts: D1PreparedStatement[] = []
      const saved: string[] = []
      const errors: string[] = []
      for (const [i, raw] of items.entries()) {
        const it = raw as { entity?: string; data?: Record<string, unknown> }
        try {
          const d = store.def(String(it.entity))
          const r = await store.prepareCreate(db, d.name, resolveDates(d, it.data ?? {}, today), ACTOR, 'agent')
          stmts.push(...r.stmts)
          saved.push(`${r.result.status === 'merged' ? '同じ日の記録に追記' : r.result.status === 'unchanged' ? '登録済み' : '追加'}: ${d.label} ${compact(r.result.row)}`)
        } catch (e) {
          errors.push(`${i + 1}件目 (${it.entity}): ${describeError(e)}`)
        }
      }
      if (errors.length) throw new HttpError(422, `入力に誤りがあるため、何も保存していません。\n${errors.join('\n')}`)
      if (stmts.length) await db.batch(stmts)
      return `${saved.length}件を保存しました。\n${saved.join('\n')}`
    },
  },
  {
    name: 'list_records',
    title: '記録を探す',
    description: '記録を新しい順に返す。期間 (from / to) と、項目 = 値 (where) で絞り込める。例: strength_sets で where {"movement_key":"back squat"}。',
    inputSchema: {
      type: 'object',
      properties: {
        entity: entityProp,
        from: { type: 'string', description: 'YYYY-MM-DD または today / yesterday' },
        to: { type: 'string', description: 'YYYY-MM-DD または today / yesterday' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最大件数 (既定 30)' },
        where: { type: 'object', description: '項目名 → 値 (完全一致)', additionalProperties: { type: 'string' } },
        trash: { type: 'boolean', description: 'true でゴミ箱の中を見る' },
      },
      required: ['entity'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (db, args) => {
      const d = store.def(String(args.entity))
      const today = todayJST()
      const rows = await store.list(db, d.name, {
        from: args.from ? resolveDate(String(args.from), today) : undefined,
        to: args.to ? resolveDate(String(args.to), today) : undefined,
        limit: clampInt(args.limit, 1, 200, 30),
        onlyDeleted: args.trash === true,
        where: (args.where as Record<string, string> | undefined) ?? undefined,
      })
      return rows.length ? `${d.label} ${rows.length}件\n${rows.map(compact).join('\n')}` : `${d.label}: 該当する記録はありません`
    },
  },
  {
    name: 'update_record',
    title: '記録を直す',
    description: '既存の記録の項目を書き換える (変更前の値は履歴に残り、元に戻せる)。プランの変更・スコアや RPE の追記に使う。id は get_context / list_records / log_records の結果にある。値を null にするとその項目を空にする。',
    inputSchema: {
      type: 'object',
      properties: { entity: entityProp, id: { type: 'string' }, changes: { type: 'object', description: '変える項目名 → 新しい値' } },
      required: ['entity', 'id', 'changes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (db, args) => {
      const d = store.def(String(args.entity))
      const changes = resolveDates(d, (args.changes as Record<string, unknown>) ?? {}, todayJST())
      if (!Object.keys(changes).length) throw new HttpError(400, 'changes が空です')
      const row = await store.update(db, d.name, String(args.id), changes, ACTOR)
      return `更新しました: ${d.label} ${compact(row)}`
    },
  },
  {
    name: 'delete_record',
    title: '記録をゴミ箱へ',
    description: '記録をゴミ箱に移す (完全には消えず、restore_record で戻せる)。ユーザーがはっきり頼んだときだけ使う。',
    inputSchema: { type: 'object', properties: { entity: entityProp, id: { type: 'string' } }, required: ['entity', 'id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (db, args) => {
      const d = store.def(String(args.entity))
      await store.softDelete(db, d.name, String(args.id), ACTOR)
      return `ゴミ箱に移しました (${d.label} id=${args.id})。restore_record で戻せます。`
    },
  },
  {
    name: 'restore_record',
    title: 'ゴミ箱から戻す',
    description: 'ゴミ箱に移した記録を元に戻す。',
    inputSchema: { type: 'object', properties: { entity: entityProp, id: { type: 'string' } }, required: ['entity', 'id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (db, args) => {
      const d = store.def(String(args.entity))
      const row = await store.restore(db, d.name, String(args.id), ACTOR)
      return `元に戻しました: ${d.label} ${compact(row)}`
    },
  },
  {
    name: 'get_summary',
    title: '期間の集計',
    description: '週・月・年 (または任意の期間) の集計: セッション数、運動時間、負荷、有酸素距離、睡眠、体重、栄養、自己ベスト更新。レポートを作るときの数字に使う。',
    inputSchema: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['week', 'month', 'year', 'custom'], description: 'week は月曜始まり' },
        date: { type: 'string', description: 'この日を含む週・月・年 (既定は今日)。YYYY-MM-DD または today / yesterday' },
        from: { type: 'string', description: 'custom のときの開始日' },
        to: { type: 'string', description: 'custom のときの終了日' },
      },
      required: ['period'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (db, args) => {
      const today = todayJST()
      const date = resolveDate(String(args.date ?? 'today'), today)
      let from: string
      let to: string
      if (args.period === 'week') {
        from = weekStart(date)
        to = addDays(from, 6)
      } else if (args.period === 'month') {
        const [y, m] = date.split('-').map(Number)
        from = `${date.slice(0, 8)}01`
        to = `${date.slice(0, 8)}${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`
      } else if (args.period === 'year') {
        from = `${date.slice(0, 4)}-01-01`
        to = `${date.slice(0, 4)}-12-31`
      } else {
        if (!args.from) throw new HttpError(400, 'custom には from が必要です')
        from = resolveDate(String(args.from), today)
        to = resolveDate(String(args.to ?? 'today'), today)
      }
      // 自己ベストの判定には期間より前の記録も要る
      const b = await store.loadBundle(db, { from: addDays(from, -400), to })
      const s = periodSummary(b, from, to)
      return `# ${from}〜${to} (${s.days}日間)\n${summaryMd(s)}`
    },
  },
  {
    name: 'describe_records',
    title: '項目の一覧',
    description: '記録の種類ごとの全項目 (型・単位・選べる値) と、種目名・スキル名の一覧を返す。項目名や選択肢に迷ったときに使う。',
    inputSchema: { type: 'object', properties: { entity: entityProp }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (_db, args) => {
      const list = args.entity ? [store.def(String(args.entity))] : defs()
      const out: string[] = []
      for (const d of list) {
        out.push(`## ${d.name} (${d.label})${d.uniqueBy ? ` — ${d.uniqueBy.join('+')} が同じなら既存の行に追記` : ''}`)
        for (const f of d.fields) {
          if (f.computed) continue
          const extra = f.type === 'enum' ? ` [${f.options!.map(o => `${o[0]}=${o[1]}`).join(', ')}]` : f.min != null || f.max != null ? ` (${f.min ?? ''}〜${f.max ?? ''})` : ''
          out.push(`- ${f.name}: ${f.type}${f.required ? ' 必須' : ''}${f.unit ? ` [${f.unit}]` : ''} — ${f.label}${extra}`)
        }
      }
      const names = (cat: typeof MOVEMENT_CATALOG) => cat.flatMap(g => g.items.map(([en, ja]) => `${en} (${ja})`)).join(', ')
      if (!args.entity || args.entity === 'strength_sets') out.push('', `種目名 (movement) の表記: ${names(MOVEMENT_CATALOG)}。一覧に無い種目は英語表記で自由に。`)
      if (!args.entity || args.entity === 'skill_logs') out.push('', `スキル名 (skill) の表記: ${names(SKILL_CATALOG)}`)
      if (!args.entity || args.entity === 'goals') out.push('', '目標の metric: e1rm:<種目> / weight / body_fat / muscle / waist / skill:<スキル> / run:<距離m> / sleep / protein')
      return out.join('\n')
    },
  },
  {
    name: 'update_profile',
    title: 'プロフィール・方針を更新',
    description: `プロフィールや方針を保存する (get_context の先頭に出る)。ユーザーが自分について教えてくれたこと・決めた方針を残す。key: ${PROFILE_FIELDS.map(f => `${f.key}=${f.label}`).join(', ')}`,
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', enum: PROFILE_FIELDS.map(f => f.key) }, value: { type: 'string', description: '保存する内容 (その項目の全文。前の内容は置き換わる)' } },
      required: ['key', 'value'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (db, args) => {
      if (!PROFILE_FIELDS.some(f => f.key === args.key)) throw new HttpError(400, `key は ${PROFILE_FIELDS.map(f => f.key).join(' / ')} のどれかにしてください`)
      if (typeof args.value !== 'string') throw new HttpError(400, 'value は文字列にしてください')
      await store.setProfile(db, String(args.key), args.value, ACTOR)
      return `プロフィールの「${PROFILE_FIELDS.find(f => f.key === args.key)!.label}」を保存しました。`
    },
  },
]

// ---------- 補助 ----------

const RELATIVE: Record<string, number> = { today: 0, 今日: 0, yesterday: -1, 昨日: -1, tomorrow: 1, 明日: 1 }

function resolveDate(v: string, today: string): string {
  const k = v.trim().toLowerCase()
  return k in RELATIVE ? addDays(today, RELATIVE[k]) : v
}

/** 日付の項目に today / yesterday などが入っていたら、日本時間の日付に直す */
function resolveDates(d: EntityDef, data: Record<string, unknown>, today: string): Record<string, unknown> {
  const out = { ...data }
  for (const f of d.fields) {
    if (f.type === 'date' && typeof out[f.name] === 'string') out[f.name] = resolveDate(out[f.name] as string, today)
  }
  return out
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback
}

/** 空の項目と時刻を省いた1行の JSON (読み上げ・再利用しやすい形) */
function compact(row: DbRow | Record<string, unknown>): string {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (v == null || k === 'created_at' || k === 'updated_at' || k === 'source') continue
    out[k] = v
  }
  return JSON.stringify(out)
}

function describeError(e: unknown): string {
  if (e instanceof HttpError) return Array.isArray(e.details) && e.details.length ? `${e.message}: ${(e.details as string[]).join(' / ')}` : e.message
  return 'サーバーでエラーが起きました'
}

// ---------- JSON-RPC ----------

interface RpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const ok = (id: RpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const fail = (id: RpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

async function handleMessage(msg: RpcMessage, db: D1Database): Promise<unknown | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return fail(null, -32600, 'Invalid Request')
  // 通知 (id なし) と、こちらが出していないリクエストへの応答は受け取るだけ
  if (typeof msg.method !== 'string' || msg.id === undefined) return null
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      return ok(msg.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok(msg.id, {})
    case 'tools/list':
      return ok(msg.id, { tools: TOOLS.map(({ run: _run, ...t }) => t) })
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === msg.params?.name)
      if (!tool) return fail(msg.id, -32602, `Unknown tool: ${String(msg.params?.name)}`)
      try {
        const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {}
        return ok(msg.id, { content: [{ type: 'text', text: await tool.run(db, args) }], isError: false })
      } catch (e) {
        // 入力の誤りなどは「道具の実行結果としてのエラー」で返す (Claude が読んで直せるように)
        if (!(e instanceof HttpError)) console.error(e)
        return ok(msg.id, { content: [{ type: 'text', text: describeError(e) }], isError: true })
      }
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`)
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

export async function handleMcp(req: Request, db: D1Database): Promise<Response> {
  // サーバーからの通知 (GET の SSE) やセッション (DELETE) は使わない
  if (req.method !== 'POST') return new Response(JSON.stringify(fail(null, -32000, 'Method not allowed')), { status: 405, headers: { Allow: 'POST', 'Content-Type': 'application/json' } })
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return json(fail(null, -32700, 'Parse error'), 400)
  }
  if (Array.isArray(body)) {
    if (!body.length || body.length > 50) return json(fail(null, -32600, 'Invalid Request'), 400)
    const out: unknown[] = []
    for (const m of body) {
      const r = await handleMessage(m as RpcMessage, db)
      if (r) out.push(r)
    }
    return out.length ? json(out) : new Response(null, { status: 202 })
  }
  const res = await handleMessage(body as RpcMessage, db)
  return res ? json(res) : new Response(null, { status: 202 })
}
