-- 記事に要約カードを添える（issue #51。src/crawler/digest.ts）。

-- 要約カードを作るか。**既定は 0 で、決めるのはユーザ。** Workers AI の無料枠を記事の数だけ
-- 使う動作なので、こちらが勝手に始めない（翻訳の translate と同じ考え方）
ALTER TABLE feeds ADD COLUMN digest INTEGER NOT NULL DEFAULT 0;

-- 要約カードを勧めたか。translate_suggested と同じ 3 値。
--   0 … まだ何も言っていない
--   1 … 直近 1 日の新着が多かったので勧めている
--   2 … ユーザが決めた（二度と勧めない）
ALTER TABLE feeds ADD COLUMN digest_suggested INTEGER NOT NULL DEFAULT 0;

-- 要約カード。**HTML ではなく値の JSON で持つ**（Podcast の transcript_summary と同じ）。
-- 画面は文字として描くだけで、v-html にもサニタイズにも通さない。
--   NULL … まだ作っていない
--   ''   … 作らないと決めた（応答が読めなかった・本文に文字が無かった）。二度と拾わない
--   その他 … {"kind": "…", "topics": […], "tldr": "…", "takeaway": "…",
--             "chars": n, "codeBlocks": n, "images": n}
--
-- 全文が後から入ったら作り直す（src/db/entries.ts の updateFullBodies が NULL に戻す）。
-- 作るのをやめたら捨てる（「切ったのにカードが出ている」状態を作らない）
ALTER TABLE entries ADD COLUMN digest TEXT;
