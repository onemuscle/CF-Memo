/** プロフィール・方針の項目 (設定画面・コネクタ共通)。値は DB の profile テーブルに key-value で入る */
export const PROFILE_FIELDS: { key: string; label: string; long?: boolean; placeholder?: string }[] = [
  { key: 'nickname', label: '呼び名' },
  { key: 'birth_year', label: '生まれ年', placeholder: '1990' },
  { key: 'sex', label: '性別' },
  { key: 'height_cm', label: '身長 (cm)' },
  { key: 'box', label: '所属ボックス・ジム' },
  { key: 'training_history', label: '競技歴・運動歴', long: true },
  { key: 'weekly_schedule', label: '週のスケジュール', long: true, placeholder: '月〜木 朝CrossFit・夜補助 / 金 完全休養 / 土日 CrossFit' },
  { key: 'long_term_goals', label: '長期目標', long: true },
  { key: 'training_policy', label: 'トレーニング方針・判断基準', long: true },
  { key: 'nutrition_policy', label: '食事の方針', long: true },
  { key: 'constraints', label: '制約・注意点 (持病・時間・設備など)', long: true },
]
