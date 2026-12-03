# API.md — Ratatoskr API 仕様

## 共通事項

- ベースパス: `/api`
- 全て JSON。リクエストボディも JSON（`application/json`）
- 認証は Cloudflare Access。Worker は `Cf-Access-Jwt-Assertion` を検証する
- 時刻は全て **Unix 秒（整数）**
- エラーレスポンス: `{ "error": { "code": "...", "message": "..." } }` + 適切な HTTP ステータス
- 型定義は `shared/types.ts` に置き、Worker と web の双方から import する

## 型定義

```ts
export interface Feed {
  id: number;
  url: string;
  siteUrl: string | null;
  title: string;
  iconUrl: string | null;
  rate: number;          // 1..5
  folder: string;        // "" は未分類
  readSeq: number;       // 既読ウォーターマーク
  unreadCount: number;
  lastFetchedAt: number | null;
  lastError: string | null;
  disabled: boolean;
  fullText: boolean;          // 記事ページから本文を取ってくるか（M7）
  fullTextSuggested: boolean; // 要約しか配信していないと見えた（勧めるだけ）
  fullTextBlocked: boolean;   // 記事ページの取得が robots.txt に禁じられていた（issue #39）
  recipeSource: 'ai' | 'score' | 'manual' | null; // 取得定義で読んでいるなら、誰が作ったか（issue #40）
  translate: boolean;         // 日本語以外の記事を訳すか（issue #42）
  translateSuggested: boolean; // 日本語ではないと見えた（勧めるだけ）
  transcribe: boolean;        // Podcast を文字起こしして要約するか（issue #46）
  transcribeSuggested: boolean; // 音声付きの記事が届いた（勧めるだけ）
  podcast: boolean;           // 音声付きの記事が届いたことがある（文字起こしの入切を出すか）
  digest: boolean;            // 記事に要約カードを添えるか（issue #51）
  digestSuggested: boolean;   // 直近 1 日の新着が多かった（要約カードと一覧モードを勧めるだけ）
  view: 'entries' | 'list';   // 開いたときの表示。list は一覧モード（issue #52）
  skimmed: boolean;           // 最近ほとんど読まずに送っている（issue #43。勧めるだけ）
  nsfw: boolean;              // 表示を有効にした端末でしか出さない（issue #23）
}

export interface Entry {
  id: number;            // 全体単調増加。順序と未読判定の基準
  feedId: number;
  url: string | null;
  title: string;
  author: string | null;
  body: string;          // サニタイズ済み HTML
  publishedAt: number | null;
  storedAt: number;
  translation?: { title: string; body: string }; // 訳文（issue #42）。訳した記事にだけ付く
  audio?: EntryAudio;    // Podcast のエピソードの音声（issue #46）。音声付きの記事にだけ付く
  digest?: EntryDigest;  // 要約カード（issue #51）。作り終えた記事にだけ付く
}

export interface EntryDigest {
  kind: 'howto' | 'update' | 'report' | 'explain' | 'other'; // やってみた / アップデート / レポート / 解説 / その他
  topics: string[];      // 扱うサービスや技術。3 個まで
  tldr: string;          // 何をした記事か。1〜2 文
  takeaway: string;      // 結論・わかったこと。1 文
  chars: number;         // 本文の文字数（コードと空白を除く）。AI を使わずに数える
  codeBlocks: number;    // コードの塊（pre）の数
  images: number;        // 画像の数
}

// 要約カードも HTML ではなく値で配る。中身は LLM の出力なので、画面は文字として描くだけ。
// 作ったとき・捨てたときは body_updated_at を刻み、未読なら updatedEntries で届け直す

export interface EntryAudio {
  url: string;                 // http / https の絶対 URL
  type: string | null;         // enclosure の type
  duration: number | null;     // 秒
  chapters: { start: number; title: string }[]; // psc:chapters。無ければ空
  transcript?: 'running' | 'done' | 'failed';   // 文字起こしの状態。始めていなければ省く
  summary?: TranscriptSummary; // 要約。done のときだけ
}

export interface TranscriptSummary {
  overview: string;            // エピソード全体の要旨
  sections: { start: number; title: string | null; text: string }[]; // チャプターか 10 分ごと
}

// 要約は HTML ではなく値で配る。中身は LLM の出力なので、画面は文字として描くだけ

// 文字起こしの全文は Entry に載せない（2 時間半で 6〜8 万字あり、全件先落としに
// 混ぜると重い）。GET /api/entries/:id/transcript で開いたときに取る。
// 要約ができたときは body_updated_at を刻み、未読なら updatedEntries で届け直す

// translation は原文（title / body）を置き換えない。どちらを出すかは画面が決める
// （既定は訳文、t で原文）。訳文が変わった・消えたときも本文の変化として
// updatedEntries で届け直す（body_updated_at を刻む）

// body には、全文取得（M7）が成功していればフィードの要約ではなく記事ページの本文が
// 入る。DB では別の列（entries.full_body）に持ち、読み出し時に COALESCE で 1 つに
// 畳んでいる。クライアントからどちらが入っているかは見えない

export interface Pin {
  id: number;
  entryId: number | null;
  title: string;
  url: string;
  pinnedAt: number;
  nsfw: boolean;         // ピンを立てた時点のフィードの印を写したもの（issue #23）
}
```

`nsfw` は**絞り込みの条件ではない。** どの読み取り API も、印の有無に関わらず全件を返す。
出すかどうかは端末ごとの設定で、クライアントが決める（`docs/DESIGN.md` §6「NSFW」）。

## 読み取り

### `GET /api/bootstrap`

起動時に 1 リクエストで必要なものを全て取得する。**このエンドポイントのレスポンスだけで操作可能な状態になること**が要件。

クエリパラメータ:

| 名前 | 既定値 | 説明 |
| --- | --- | --- |
| `feeds` | 5 | 記事本文をインラインで含めるフィード数（レート降順の上位から） |
| `entriesPerFeed` | 50 | 1 フィードあたりの記事数上限 |

```jsonc
{
  "serverTime": 1755000000,
  "schemaVersion": 1,
  "feeds": [ /* Feed[]。レート降順、同率は未読数降順 */ ],
  "entries": [ /* Entry[]。上位フィードの未読記事 */ ],
  "pins": [ /* Pin[] */ ],
  "maxEntryId": 12345      // この時点でサーバが持つ最大 entries.id
}
```

`maxEntryId` は以降の差分取得のカーソルになる。

### `GET /api/entries`

バックグラウンドで残りの記事を引くための一括取得。

| 名前 | 既定値 | 説明 |
| --- | --- | --- |
| `sinceId` | 0 | この id より大きい記事を返す |
| `feedId` | — | 指定時はそのフィードに限定 |
| `unreadOnly` | true | 未読のみ（`id > read_seq` かつ手動未読を含む） |
| `limit` | 500 | 最大 1000 |

```jsonc
{
  "entries": [ /* Entry[]。id 昇順 */ ],
  "nextSinceId": 12800,    // 続きがある場合。無ければ null
  "hasMore": true
}
```

**ページングは必ず `sinceId` で行う。** オフセットは使わない（取得中に新着が入ると重複・欠落する）。

### `GET /api/sync`

複数端末間の差分同期。起動後の定期ポーリング（既定 5 分間隔）と、タブがフォアグラウンドに戻ったときに叩く。

| 名前 | 説明 |
| --- | --- |
| `entryCursor` | クライアントが持つ最大 entry id |
| `since` | 前回の応答の `serverTime`。`updatedEntries` の起点にだけ使う（後述） |

```jsonc
{
  "serverTime": 1755000300,
  "feeds": [ /* Feed[] 全件。readSeq / unreadCount を含む */ ],
  "newEntries": [ /* entryCursor より大きい Entry[]。1 回あたり最大 1000 件 */ ],
  "updatedEntries": [ /* entryCursor 以下の未読のうち、since 以降に本文が変わった Entry[]。件数で打ち切らない */ ],
  "pins": [ /* Pin[] 全件 */ ],
  "deletedPinIds": [],
  "maxEntryId": 12900
}
```

クライアントは受け取った `readSeq` を `Math.max(local, remote)` でマージする。**上書きしない。**

`unreadCount` はそのまま採用せず、当てた後に手元で数え直す（`u` で未読に戻した記事はサーバが知らず、保持期間で手元から消した記事はサーバにまだある）。

`maxEntryId` は**次回の `entryCursor` に送り返す値**であり、サーバが持つ最大 id とは限らない。`newEntries` が 1000 件で打ち切られた場合は、実際に返した最後の記事の id を返す。カーソルを返した範囲の先まで進めると、その間の記事を二度と取りに来られないため。続きは次の同期で返る。

### 本文が後から変わった記事（`updatedEntries`）

全文（`docs/DESIGN.md`「要約フィードの全文取得」）は記事を入れた後に埋まり、予算切れや Bluesky の返信待ちで次のクロールまで持ち越すこともある。その間に同期した端末は全文の前の本文を持っていき、`newEntries` だけでは全文に追いつけない。そこで、取り込んだ後に本文が変わった時刻を `entries.body_updated_at` に刻み、`since` と比べて返す。

- 刻むのは読み出し（`COALESCE(NULLIF(full_body, ''), body)`）が変わるとき。全文が入ったときと、全文取得を切って要約に戻したとき
- 返すのは**端末が持っている範囲（`id <= entryCursor`）の未読**だけ。それより新しい記事は `newEntries` が最新の本文で返す。既読の記事は読み進める妨げにならず、返すと保持期間で手元から消した記事が戻ってくる
- `since` から 60 秒さかのぼって引く。刻むのはクロールの Worker なので、時計のずれで前回の応答に間に合わなかった書き込みを拾うため。重なった分は同じ記事が二度届くだけで、クライアントは id で置き換えるので結果は変わらない
- **件数で打ち切らない。** 打ち切って `serverTime` を戻すと、同じ秒に刻まれた記事（全文取得を切ったときはフィードの全記事が同じ秒になる）が上限を超えた時点で、次の同期も同じ範囲を引き直して先へ進めなくなる。上限が無くても件数は小さい。全文が入るのは cron 1 回あたり予算の 20 件までで、全文取得を切ったときに戻るのは要約

クライアントは `newEntries` と同じく手元の記事を id で置き換える。読んでいるフィードの一覧にも載せ替える。

### `feeds` と `pins` を全件返している理由

`since` 以降に変化したものだけを返す方が転送量は小さいが、現在のスキーマには **`feeds` の更新時刻も `pins` の削除記録も無い**。`read_seq` を動かすのは他端末なので `last_fetched_at` では代用できず、変化の検出を諦めて絞り込むと複数端末同期そのものが壊れる。

そのため当面は全件返し、`deletedPinIds` は常に空を返す。想定規模（50〜150 フィード）なら数十 KB で収まる。変更追跡（`feeds` の更新時刻、削除済みピンの記録）は書き込みを実装する M4 / M6 で足し、そのときに `feeds` と `pins` でも `since` を使う。

## 書き込み

### `POST /api/read`

既読ウォーターマークの更新。outbox からまとめて送られる。

```jsonc
{
  "marks": [
    { "feedId": 1, "watermark": 12345 },
    { "feedId": 7, "watermark": 12290 }
  ]
}
```

サーバ側の処理は `UPDATE feeds SET read_seq = MAX(read_seq, ?) WHERE id = ?` を `batch()` で実行する。

**冪等。** 同じリクエストを何度送っても、順序が入れ替わっても結果は同じ。

レスポンス:

```jsonc
{
  "feeds": [ { "id": 1, "readSeq": 12345, "unreadCount": 0 } ]
}
```

### `POST /api/events`

読み方のデータ（issue #43）。outbox からまとめて送られる。1 リクエスト 200 件まで（`MAX_EVENTS_PER_REQUEST`）。急がないデータなので、端末は 20 件溜まるかタブを離れるまで送らない。

```jsonc
{
  "events": [
    { "id": "<端末が振る UUID>", "kind": "dwell", "at": 1790000000, "feedId": 1, "entryId": 12345, "seconds": 42 },
    { "id": "...", "kind": "link", "at": 1790000000, "feedId": 1, "entryId": 12345, "url": "https://..." },
    { "id": "...", "kind": "open", "at": 1790000000, "feedId": 1, "entryId": 12345 }
  ]
}
```

**冪等。** 同じ id は 1 件になる（`INSERT OR IGNORE`）。サーバは記事とフィードの見出し・URL を
写して残す（記事が保持期間で消えても、何の記事だったか分かるように）。応答は `{ "accepted": 件数 }`。

### `POST /api/entries/:id/unread`

個別の記事を未読に戻す。`entry_states` に行を作る。ウォーターマークは動かさない。

### `DELETE /api/entries/:id/unread`

未読に戻した記事を既読に戻す（`entry_states` の行を削除）。

### `GET /api/entries/:id/transcript`

Podcast のエピソードの文字起こし（issue #46）。始めていなければ 404。

```jsonc
{
  "state": "running",          // running | done | failed
  "segments": [ { "start": 0, "text": "こんにちは" } ], // Whisper の区間。start は音声の頭からの秒
  "paragraphs": null,          // 清書した段落（segments と同じ形）。全ての区切りを清書し終えるまで null
  "summary": null              // done のときだけ要約（TranscriptSummary）
}
```

`paragraphs` は句読点を補って段落にまとめ、固有名詞を直したもの。画面はこちらを出し、
`segments` は清書前を確かめるために返す。

途中（running）でも起こした分を返す。要約も返すのは、読み流した後に要約ができた記事
（差分同期は未読しか届け直さない）でも、ここを開けば読めるようにするため。

### `GET /api/ai-usage`

Workers AI の直近 7 日の使用量（issue #51）。購読管理画面が開いたときに取る。

```jsonc
{
  "usage": [
    {
      "day": 1796256000,      // UTC の 0 時の Unix 秒（無料枠は UTC の 0 時で戻る）
      "purpose": "digest",    // translate | digest | podcast | other
      "calls": 42,            // 呼び出した回数（失敗も含む）
      "failures": 0,          // そのうち失敗した（障害・無料枠切れ）回数
      "inputTokens": 120000,  // テキスト生成のトークン数（応答の usage から）
      "outputTokens": 9000,
      "audioSeconds": 0       // 文字起こしした音声の秒数
    }
  ]
}
```

新しい日から、同じ日の中は用途の順。日と用途ごとにモデルを足し合わせて返す。**neurons は含まない**
（Workers AI の応答に無い）。`/api/health` に載せないのは、あちらが認証の対象外だから。

### `POST /api/pins`

```jsonc
{ "entryId": 123, "title": "...", "url": "https://...", "nsfw": false }
```

`url` は必須。`title` と `url` は、記事が保持期間を過ぎて削除されてもピンが生き残るよう非正規化して保存する。

**`title` は空でよい。** タイトルを配らないフィード（Bluesky のプロフィール RSS）の記事は題を持たないので、必須にするとその記事だけピンできない——しかもクライアントは 400 を「送り直しても通らない」として捨てるため、画面には出たままリロードで消える。空で届いたときは、記事がまだあれば**本文の書き出しを見出しにして控える**（「タイトルを配らないフィード」と同じ規則）。記事が既に無ければ空のまま控え、一覧は URL を出す。

**`nsfw` はサーバが記事のフィードから写す。** 要求の `nsfw`（省けば `false`）は、記事から引けないときの控えで、記事が残っていれば使わない。記事が既に無いときは、同じ `url` のピンが持っていた印と要求の `nsfw` のどちらかが立っていれば立てる。記事が消えた後の送り直しや、クライアントの手元にしか残っていない記事のピンで、隠すはずのピンを表に出さないため。

同一 URL への重複追加は `INSERT OR REPLACE` で吸収する（冪等）。

**記事の中のリンクのピンも同じ形で送る**（`docs/UX.md`「記事内のリンク」）。`entryId` は元の記事、`url` はリンク先、`title` はリンクの文字。サーバから見れば記事のピンと区別は無い（`nsfw` も元の記事のフィードから写す）。`title` を空で送ると元の記事の本文の書き出しで埋まり、一覧の見出しと開く先が食い違うので、クライアントは空のときリンク先の URL を入れて送る。

**`title` が URL の形なら、サーバがリンク先のページを引いてタイトルで置き換える**（issue #34）。URL の形とは、`http(s)://` で始まる URL そのものか、省略された URL を指す。後者は Bluesky がリンクの文字を `example.com/path...` と切り詰めるためで、省略記号（`...` / `…`）を除いた文字が `url` のスキームを落とした頭と一致するものを採る。ただし `.` か `/` を含むものに限る（`note` のように、ホスト名の頭と重なるだけの言葉を除くため）。`og:title` があればそれを、無ければ最初の `<title>` を採る。文字コードは BOM → `Content-Type` の charset → 頭 1024 バイトの `<meta>` の宣言 → UTF-8 の順で決める（Shift_JIS / EUC-JP のページがあるため）。リダイレクトは辿る。読むのは `</head>` が見えるまでで、多くても頭の 512 KiB、打ち切りは 5 秒。ピンの送信は outbox が既読の送信とまとめて待つので、クロール（15 秒）より短くしてある。引けない（エラー応答・HTML 以外・打ち切り）ときは送られた `title` のまま控える。応答の `pin.title` が置き換え後の見出しで、クライアントはこれを手元のピンに写す。

### `DELETE /api/pins/:id`

## フィード管理

### `POST /api/feeds`

```jsonc
{ "url": "https://example.com/", "rate": 3, "folder": "tech" }
```

`url` はサイト URL でもフィード URL でもよい。サイト URL の場合は `<link rel="alternate" type="application/rss+xml">` を探してフィード URL を発見する（`HTMLRewriter` を使う）。**`<link>` が 1 つも無ければ、同一サイト内のフィードらしい `<a href>`（`.xml` / `.rdf` / `.atom` / `.rss` で終わる、または `/feed` `/rss` `/atom` で終わる）を候補にする。それでも見つからなければ、パスを 1 段ずつ 3 段まで遡って同じことを試す**（記事詳細ページにフィードの在処を書いていないサイトがある）。**遡って見つけたものは、候補が 1 件でも 300 を返して選ばせる。** 貼られた URL とは違う場所のフィードなので、黙って登録しない。

**RSS を出していないが取り込み方を決め打ちで持っているサイト**（`docs/DESIGN.md` の「RSS を出さないサイトを取り込む」）の URL は、ページを取らずにそのままフィードとして登録する。

登録後、**同期的に初回クロールを実行**してから返す。ユーザが登録直後に記事を読めるようにするため。

候補が複数あるか、上の階層まで遡って見つけた場合は 300 相当を返し、候補を提示する。応答には候補を見つけたページ（`foundAt`）を含める。**貼られた URL と違うことがある**ので、画面はそれを伝えたうえで選ばせる。

```jsonc
{ "candidates": [ { "url": "...", "title": "..." } ] }
```

**フィードが 1 つも見つからなければ、貼られたページから取得定義を推定する**（issue #40。`docs/DESIGN.md` の「取得定義」）。推定できたら、その候補を 300 で返す。候補には定義と、それで取れた見出しが付く。

```jsonc
{ "candidates": [ { "url": "...", "title": "...", "recipe": { /* 取得定義 */ }, "recipeSource": "score", "preview": ["見出し", "..."] } ] }
```

**`recipe` を付けて送ると、自動検出をせずにその定義で読むフィードとして登録する。** 推定した候補を選んだときは候補の `recipe` と `recipeSource` をそのまま送り返し、開発時に書いた定義を貼るときは `recipe` だけを送る（`recipeSource` は `manual` になる）。定義はサーバが確かめ、読めなければ 400。推定しようとしたページが robots.txt で禁じられていたら、その理由を添えて 404。

### `PATCH /api/feeds/:id`

`rate`、`folder`、`title`、`disabled`、`fullText`、`nsfw`、`translate`、`transcribe`、`digest`、`view` を更新する。`title` はフィードの提供する値を上書きするユーザ指定値。

`nsfw` を変えると、**そのフィードの記事を指すピンの `nsfw` も同じ値に揃える**（1 つの batch）。記事が保持期間で消えたピンは、どのフィードの記事だったかを引けないので動かさない。

`fullText` は「記事ページから本文を取ってくるか」。**既定は false で、決めるのはユーザ。** 相手のサーバに記事の数だけ取りに行く動作なので、こちらが勝手に始めない。クロール時に要約しか配信していないと見えたフィードは `fullTextSuggested` が立ち、購読管理画面がそれを勧める。

`translate` は「日本語以外の記事を訳すか」（issue #42）。`fullText` と同じく既定は false で、決めるのはユーザ。切ると訳文を捨て、訳文の付いていた記事は `updatedEntries` で原文に戻して届け直す。

`transcribe` は「Podcast を文字起こしして要約するか」（issue #46）。既定は false で、決めるのはユーザ。対象はフィードごとに音声付きの最新 3 件。入れても手動更新では起こさず、次の cron から取り掛かる。**切っても済んだ文字起こしと要約は捨てない**（訳文と違って原文を置き換えず、作り直すと音声の長さだけ Workers AI を使い直すため）。

`digest` は「記事に要約カードを添えるか」（issue #51）。既定は false で、決めるのはユーザ。入れると未読に新しい記事から作る（手動更新の経路で、1 回 10 件まで。残りは次の取得で作る）。**切ると作ったカードを捨て**、カードの付いていた記事は `updatedEntries` でカード無しに戻して届け直す。

`view` は開いたときの表示（issue #52）。`entries`（既定。1 件ずつ本文を出す）か `list`（一覧モード）。それ以外は 400。表示だけの設定で、記事には触らない。`digest` と勧め（`digestSuggested`）を共にしているので、どちらかを指定すると勧めは止まる。

### `DELETE /api/feeds/:id`

記事も CASCADE で削除される。ピンは残る。

### `POST /api/feeds/:id/fetch`

手動での即時クロール。`next_fetch_at` を無視して実行し、更新後の Feed と新着 Entry を返す。

`entries` には**新着に加えて、全文取得（M7）で本文が差し替わった記事と、訳文が入った記事（issue #42）も入る。** 要約カードができた記事（issue #51）も同じ。どれも既にクライアントが持っている記事なので `sinceId` の差分には出てこず、これを返さないと `fullText` を入れた直後に手持ちの未読が要約のまま残る。クライアントは id で上書きマージする。

### `POST /api/feeds/fetch-all`

全フィードの即時クロール。サブリクエスト上限があるため、内部で分割して処理し、進捗は返さない（完了時にまとめて返す）。フィード数が多い場合はタイムアウトの可能性があるので、クライアント側は `GET /api/sync` でのフォローアップを前提にする。

## OPML

### `GET /api/opml`

`Content-Type: text/x-opml` で購読リストを返す。フォルダは `<outline>` の入れ子で表現し、レートは `ratatoskr:rate` 属性として出力する（他のリーダーからは無視される）。NSFW の印が付いたフィードには `ratatoskr:nsfw="1"` を付け、取り込み時に戻す。

### `POST /api/opml`

`multipart/form-data` または `text/x-opml` の生ボディを受け付ける。

文字コードは BOM → XML の宣言 → `Content-Type` の charset（`multipart/form-data` ならファイルのパートの Content-Type）→ UTF-8 の順で決める（issue #37）。Shift_JIS で書き出された OPML があるため。宣言を charset より先に見るのは、charset を `utf-8` 固定で付けて送るクライアントがあるため（`docs/DESIGN.md` の「要約フィードの全文取得」）。

```jsonc
{
  "imported": 42,
  "skipped": 3,        // 既に購読済み
  "failed": [ { "url": "...", "reason": "..." } ]
}
```

インポート時に初回クロールは**しない**。`next_fetch_at = 0` を設定して通常の cron に拾わせる（大量登録で上限に当たるのを避けるため）。

## LDR API との差分

参考までに、livedoor Reader API から意図的に変えた点。

| LDR | Ratatoskr | 理由 |
| --- | --- | --- |
| `ApiKey` をフォームパラメータで送る | Cloudflare Access の JWT | 認証をアプリから追い出す |
| `POST /api/subs` で全件取得 | `GET /api/bootstrap` で記事本文まで一括 | 起動時のラウンドトリップを 1 回にする |
| `/api/unread` をフィード単位で都度呼ぶ | `GET /api/entries` で一括先落とし | 想定規模なら全件手元に置ける |
| `last_stored_on`（タイムスタンプ） | `watermark`（entry id） | 時刻は巻き戻りうる。採番 id なら単調性が保証される |
| `application/x-www-form-urlencoded` | JSON | 型定義を共有するため |
