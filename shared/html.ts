/**
 * HTML の文字列の扱いで、Worker と画面が同じ答えを出さなければならないもの。
 */

/**
 * コードと、文章でない要素。中のテキストは文章として扱わない。
 *
 * - Worker: 翻訳は訳さずに残し、要約カードは材料にも文字数にも入れない（src/crawler/rewriter.ts）
 * - 画面: 一覧モード（issue #52）の行の書き出しと文字数に入れない（web/src/lib/skim.ts）
 *
 * **要約カードの「N 字」と一覧の行の「N 字」は同じ見た目で並ぶ**ので、片方だけタグを
 * 足すと同じ記事の字数が画面によって食い違う。数え方の本体は実行環境が違う
 * （HTMLRewriter と文字列処理）ので二重だが、対象のタグはここ 1 つで持つ
 */
export const CODE_TAG_NAMES = ['pre', 'code', 'kbd', 'samp', 'var', 'script', 'style'] as const;

/**
 * 名前付きの実体参照。HTML5 の表は 2000 件を超えるが、持ち込む理由が無い。
 * 定義済みの 5 つと、配信側が書き出す定番（引用符・ダッシュ・三点リーダーなど）だけ戻す。
 * 知らない名前はそのまま残す（消すより、字面が出た方が読み手には分かる）
 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  times: '×',
  copy: '©',
  reg: '®',
  trade: '™',
  yen: '¥',
};

/**
 * テキストの実体参照を文字に戻す。見出し（src/crawler/title.ts）と、一覧モードの行の
 * 書き出し（web/src/lib/skim.ts）が使う。どちらもテキストとして描くので、戻さないと
 * `A &amp; B` が画面にそのまま出る
 */
export function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/gu, (whole, ref: string) => {
    if (!ref.startsWith('#')) return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;

    const code =
      ref[1] === 'x' || ref[1] === 'X' ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    // 単独のサロゲートを作らない。作ると、割れたペアと同じく U+FFFD になる
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    return String.fromCodePoint(code);
  });
}
