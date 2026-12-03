-- Workers AI の 1 日の使用量（issue #51。src/lib/ai-usage.ts）。
--
-- 翻訳・要約カード・Podcast の文字起こしが同じ無料枠を取り合うので、用途ごとにどれだけ
-- 使ったかを見えるようにする。Workers AI の応答からは neurons が取れないので、取れるもの
-- （呼び出し回数・テキスト生成のトークン数・文字起こしした音声の秒数）を数える。
--
--   day … 日付。UTC の 0 時の Unix 秒（Workers AI の無料枠は UTC の 0 時で戻る）
--   purpose … 用途。translate / digest / podcast / other（本文の位置決め・取得定義の推定）
--   model … モデルの名前
--   calls … 呼び出した回数（失敗も含む）
--   failures … そのうち投げた（障害・無料枠切れ）回数
--   input_tokens / output_tokens … 応答の usage から。返さないモデルは 0 のまま
--   audio_seconds … 文字起こしした音声の秒数（Whisper の transcription_info.duration）
--
-- 1 回の実行ぶんを手元で足し合わせてから、実行の終わりに 1 度だけ足し込む（呼び出しの
-- たびに書くと、D1 への問い合わせが AI の呼び出しと同じ数だけ増える）
CREATE TABLE ai_usage (
  day INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  audio_seconds REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, purpose, model)
);
