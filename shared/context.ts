/**
 * VITALOG の「現状のまとめ」を作る (CLI・コネクタ共通)。
 */
import {
  addDays,
  dailyValues,
  durationLabel,
  goalProgress,
  liftSummaries,
  loadStatus,
  movingAverage,
  nutritionByDay,
  paceLabel,
  periodSummary,
  readiness,
  targetFor,
  weekStart,
  weeklyRate,
  type Bundle,
  type PeriodSummary,
} from './analytics.ts'

/** 日本時間の今日 (Worker は UTC で動くため、日付は必ずこれで決める) */
export function todayJST(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

const fmtMin = (m: number | null) => (m == null ? '—' : `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}`)

export function summaryMd(s: PeriodSummary): string {
  const lines = [
    `- セッション ${s.sessions}回 (${Object.entries(s.sessionsByType).map(([k, v]) => `${k} ${v}`).join(', ') || 'なし'}) / 運動 ${s.trainingMin}分 / 負荷 ${s.load}`,
    `- 有酸素距離: ${Object.entries(s.cardioKm).map(([k, v]) => `${k} ${v}km`).join(', ') || 'なし'}`,
    `- 睡眠 平均 ${fmtMin(s.avgSleepMin)} (${s.sleepNights}日分) / 疲労 平均 ${s.avgFatigue ?? '—'}/5`,
    `- 体重 平均 ${s.avgWeight ?? '—'}kg (期間内 ${s.weightChange != null ? (s.weightChange > 0 ? '+' : '') + s.weightChange : '—'}kg)`,
    `- 栄養 平均 ${s.avgKcal ?? '—'}kcal / P ${s.avgProtein ?? '—'}g (${s.nutritionDays}日分)`,
  ]
  if (s.prs.length) lines.push(`- 自己ベスト: ${s.prs.map(p => `${p.date.slice(5)} ${p.movement} ${p.kind === 'e1rm' ? `e1RM ${p.value}` : `${p.reps}RM ${p.value}`}kg`).join(' / ')}`)
  if (s.skillUpdates.length) lines.push(`- スキル: ${s.skillUpdates.map(k => `${k.date.slice(5)} ${k.skill} ${k.level}${k.maxUnbroken != null ? ` 連続${k.maxUnbroken}` : ''}`).join(' / ')}`)
  return lines.join('\n')
}

/**
 * 現状のまとめ (Markdown)。Claude Code (cfm context) と Claude アプリのコネクタ (get_context) が同じものを読む。
 * today は日本時間の今日 (YYYY-MM-DD) を呼び出し側が渡す。
 */
export function buildContext(b: Bundle, today: string, days = 28): string {
  const rows = (n: string) => (b.data[n] ?? []) as Record<string, unknown>[]
  const out: string[] = []
  out.push(`# VITALOG コンテキスト (${today} 時点・日本時間)`, '')
  out.push('## プロフィール・方針 (DB の profile)')
  const prof = Object.entries(b.profile)
  if (!prof.length) out.push('- 未登録。ユーザーに確認して保存すること')
  for (const [k, v] of prof) out.push(`- **${k}**: ${String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\n/g, ' / ')}`)

  out.push('', '## 目標')
  const goals = rows('goals').filter(g => !g.status || g.status === 'active')
  if (!goals.length) out.push('- 登録なし')
  for (const g of goals) {
    const p = goalProgress(b, g, today)
    out.push(`- [P${g.priority ?? '-'}] ${g.title} — 現在 ${p.currentLabel} / 目標 ${g.target_value ?? '—'}${g.unit ?? ''} (${g.target_date ?? '期限なし'}) / 達成率 ${p.pct ?? '—'}% / 到達予想 ${p.projectedDate ?? '—'}${p.onTrack === false ? ' ⚠期限に間に合わないペース' : ''}`)
  }

  out.push('', '## プラン (今日〜7日先)')
  const plans = rows('plans')
    .filter(p => String(p.date) >= today && String(p.date) <= addDays(today, 7))
    .sort((a, z) => String(a.date).localeCompare(String(z.date)))
  if (!plans.length) out.push('- 登録なし')
  for (const p of plans) {
    out.push(`- ${p.date}${p.date === today ? ' (今日)' : ''} ${p.time_of_day ?? ''} [${p.status ?? 'planned'}] ${p.title ?? ''} id=${p.id}`.replace(/  +/g, ' '))
    if (p.body) for (const line of String(p.body).split('\n')) out.push(`  ${line}`)
  }

  out.push('', '## 今日のコンディション')
  const rd = readiness(b, today)
  out.push(`- 目安スコア ${rd.score ?? '—'} (${rd.level}) ${rd.components.map(c => `${c.label} ${c.value}`).join(' / ')}`)
  for (const a of rd.advice) out.push(`- ${a}`)
  const ls = loadStatus(b, today)
  out.push(`- 負荷: 直近7日 ${ls.acute7} / 週平均(28日) ${ls.chronic28} / 負荷比 ${ls.acwr ?? '—'} (${ls.zone})`)

  const inj = rows('injuries').filter(i => i.status !== 'resolved')
  out.push('', '## 怪我・不調 (未解決)')
  if (!inj.length) out.push('- なし')
  for (const i of inj) out.push(`- ${i.body_part} (${i.status}, ${i.started_on}〜) ${i.description ?? ''}${i.avoid ? ` 避ける: ${i.avoid}` : ''}`)

  out.push('', `## 直近${days}日のまとめ`)
  out.push(summaryMd(periodSummary(b, addDays(today, -(days - 1)), today)))
  const ws = weekStart(today)
  out.push('', `## 今週 (${ws}〜)`, summaryMd(periodSummary(b, ws, addDays(ws, 6))))

  out.push('', '## 主要リフト (推定1RMベスト・最近の記録)')
  const lifts = liftSummaries(rows('strength_sets')).slice(0, 12)
  if (!lifts.length) out.push('- 記録なし')
  for (const L of lifts) {
    const rms = [1, 3, 5].filter(r => L.repMaxes[r]).map(r => `${r}RM ${L.repMaxes[r].weight}`).join(', ')
    out.push(`- ${L.movement}: e1RM ${L.bestE1rm ?? '—'}kg (${L.bestE1rmDate ?? '—'}) ${rms ? `/ ${rms}` : ''} / 最終 ${L.lastDate}`)
  }

  out.push('', '## 体組成・栄養')
  const avg = movingAverage(dailyValues(rows('body_metrics'), 'weight_kg'))
  const rate = weeklyRate(avg, today)
  out.push(`- 体重7日平均 ${avg.length ? avg[avg.length - 1].value : '—'}kg / ペース ${rate ? `${rate.perWeek}kg/週` : '—'}`)
  const t = targetFor(rows('nutrition_targets'), today)
  out.push(`- 現在の栄養目標: ${t ? `${t.phase} ${t.kcal}kcal P${t.protein_g} F${t.fat_g} C${t.carbs_g} (${t.start_date}〜)` : '未設定'}`)
  const nut = nutritionByDay(rows('nutrition_entries')).filter(d => d.date >= addDays(today, -6))
  out.push(`- 直近7日の食事記録: ${nut.length}日分 ${nut.map(d => `${d.date.slice(5)} ${d.kcal ?? '—'}kcal P${d.protein_g ?? '—'}`).join(' / ')}`)
  const sups = rows('supplements').filter(s => s.active !== 0)
  if (sups.length) out.push(`- サプリ: ${sups.map(s => `${s.name} ${s.dose ?? ''}`).join(', ')}`)

  out.push('', `## 直近7日の記録`)
  for (let k = 6; k >= 0; k--) {
    const d = addDays(today, -k)
    const items: string[] = []
    for (const w of rows('workouts').filter(r => r.date === d)) items.push(`${w.type} ${w.title ?? ''} ${w.result ? `→ ${w.result}` : ''} ${w.rpe ? `RPE${w.rpe}` : ''}${w.duration_min ? ` ${w.duration_min}分` : ''}`.trim())
    for (const s of rows('strength_sets').filter(r => r.date === d)) items.push(`${s.movement} ${s.weight_kg}kg×${s.reps}${s.sets && Number(s.sets) > 1 ? `×${s.sets}` : ''}`)
    for (const c of rows('cardio_sessions').filter(r => r.date === d)) items.push(`${c.modality} ${c.distance_m ? `${Number(c.distance_m) / 1000}km` : ''} ${durationLabel(c.duration_s as number)} ${c.pace_s_per_km ? paceLabel(c.pace_s_per_km as number) : ''} ${c.avg_hr ? `HR${c.avg_hr}` : ''}`.trim())
    for (const s of rows('sleep_logs').filter(r => r.date === d)) items.push(`睡眠 ${fmtMin(s.duration_min as number)}`)
    for (const w of rows('wellness').filter(r => r.date === d)) items.push(`疲労${w.fatigue ?? '-'} 筋肉痛${w.soreness ?? '-'}`)
    out.push(`- ${d}: ${items.join(' / ') || '記録なし'}`)
  }

  out.push('', '## 記録の抜け (データ不足)')
  const gaps: string[] = []
  const has = (n: string, d = 7) => rows(n).some(r => String(r.date ?? r.start_date) >= addDays(today, -d))
  if (!has('body_metrics')) gaps.push('体重: 直近7日なし')
  if (!has('sleep_logs')) gaps.push('睡眠: 直近7日なし')
  if (!has('nutrition_entries')) gaps.push('食事: 直近7日なし')
  if (!has('wellness')) gaps.push('コンディション: 直近7日なし')
  if (!rows('goals').length) gaps.push('目標: 未登録')
  if (!t) gaps.push('栄養目標: 未設定')
  out.push(gaps.length ? gaps.map(g => `- ${g}`).join('\n') : '- 特になし')

  const reports = rows('reports').sort((a, z) => String(z.end_date).localeCompare(String(a.end_date)))
  if (reports.length) out.push('', '## 最新のコーチレポート', `- ${reports[0].title} (${reports[0].start_date}〜${reports[0].end_date})`)
  return out.join('\n')
}
