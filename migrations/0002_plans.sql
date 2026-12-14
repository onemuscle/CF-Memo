-- 0002: プラン (その日にやる予定のメニュー)。Claude が組み、声や文字の指示で書き換える
-- 追加のみ。既存のテーブル・データには触れない

CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  time_of_day TEXT,
  title TEXT NOT NULL,
  body TEXT,
  status TEXT,
  reason TEXT,
  note TEXT,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX idx_plans_date ON plans(date);
