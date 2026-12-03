-- フィードの表示（issue #52）。
--   entries … 1 件ずつ本文を出す（今までどおり）
--   list    … 未読を 1 行ずつ並べ、読む前に選り分ける（一覧モード）
--
-- 勧めは要約カードの digest_suggested と共にする（新着の多いフィードに両方まとめて勧める）。
-- どちらかを決めたら、その時点で勧めをやめる
ALTER TABLE feeds ADD COLUMN view TEXT NOT NULL DEFAULT 'entries' CHECK (view IN ('entries', 'list'));
