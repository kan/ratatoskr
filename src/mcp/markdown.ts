/**
 * サニタイズ済みの本文（HTML）を、MCP で返す Markdown とリンクの一覧に直す（issue #59）。
 *
 * **リンクを潰さない。** 裏取りでは本文中のチケット申込ページや公演詳細ページへのリンクが
 * 手がかりになるので、本文の中に `[文字](URL)` で残し、別に一覧でも返す。画像も alt と URL を
 * 残す（日程表が画像のときの手がかりになる）。
 *
 * 渡ってくるのはサニタイズ済みの本文なので、タグは src/crawler/sanitize.ts の ALLOWED_TAGS に
 * あるものしか来ない。URL も絶対 URL に直されている。
 */

import { decodeEntities } from '../../shared/html';
import { elementScope, htmlResponse, onEndTag } from '../crawler/rewriter';

export interface ArticleLink {
  text: string;
  url: string;
}

export interface MarkdownResult {
  markdown: string;
  links: ArticleLink[];
}

const HEADINGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/** 前後を空行で区切るブロック */
const PARAGRAPH_TAGS = new Set(['p', 'figure', 'dl', 'caption']);

/** 改行で区切るだけのブロック。空行まで入れると、細かく div で組んだ本文が間延びする */
const LINE_TAGS = new Set(['div', 'figcaption', 'dt']);

export async function htmlToMarkdown(html: string): Promise<MarkdownResult> {
  let out = '';
  let pending = '';
  let preDepth = 0;
  const lists: { ordered: boolean; next: number }[] = [];
  const links: ArticleLink[] = [];
  const seenLinks = new Set<string>();
  let table: { row: number; cells: number } | null = null;

  /**
   * 溜めたテキストを書き出す。**要素の境目ごとに書き出す。** HTMLRewriter のテキストは
   * 任意の位置で切れて届き、実体参照（`&amp;`）も途中で割れうるので、1 片ずつは解けない。
   * 実体参照が要素をまたぐことは無いので、境目でまとめて解けば割れない
   */
  const flush = () => {
    if (pending === '') return;
    let text = decodeEntities(pending);
    pending = '';
    if (preDepth === 0) {
      text = text.replace(/\s+/gu, ' ');
      if (out === '' || /\s/u.test(out.at(-1) ?? '')) text = text.replace(/^ /u, '');
    }
    out += text;
  };

  /**
   * 末尾の空白を落とす。**末尾から数える。** `/[ \t]+$/` は先頭から全ての位置で試すので、
   * 要素の境目ごとに呼ぶと本文の長さの 2 乗になる（全文は数十万字になりうる）
   */
  const trimTrailingSpaces = () => {
    let end = out.length;
    while (end > 0 && (out[end - 1] === ' ' || out[end - 1] === '\t')) end -= 1;
    if (end < out.length) out = out.slice(0, end);
  };
  const ensureLine = () => {
    trimTrailingSpaces();
    if (out !== '' && !out.endsWith('\n')) out += '\n';
  };
  const ensureBlank = () => {
    ensureLine();
    if (out !== '' && !out.endsWith('\n\n')) out += '\n';
  };

  /** 開始タグと終了タグの両方で、先に溜めたテキストを書き出してから手を入れる */
  const scope = (element: Element, enter: () => void, leave: () => void) =>
    elementScope(
      element,
      () => {
        flush();
        enter();
      },
      () => {
        flush();
        leave();
      },
    );

  /** 同じ記号で挟むインライン要素（太字とコード） */
  const wrap = (element: Element, mark: string) =>
    scope(
      element,
      () => (out += mark),
      () => (out += mark),
    );

  /** 一覧の前後。入れ子の一覧は改行だけで続け、外側の一覧は段落として空行で区切る */
  const listBreak = () => (lists.length === 0 ? ensureBlank() : ensureLine());

  await new HTMLRewriter()
    .on('*', {
      element(element) {
        const tag = element.tagName;
        const level = HEADINGS[tag];

        if (level !== undefined) {
          scope(
            element,
            () => {
              ensureBlank();
              out += `${'#'.repeat(level)} `;
            },
            ensureBlank,
          );
        } else if (PARAGRAPH_TAGS.has(tag)) {
          scope(element, ensureBlank, ensureBlank);
        } else if (LINE_TAGS.has(tag)) {
          scope(element, ensureLine, ensureLine);
        } else if (tag === 'br') {
          flush();
          trimTrailingSpaces();
          out += '\n';
        } else if (tag === 'hr') {
          flush();
          ensureBlank();
          out += '---';
          ensureBlank();
        } else if (tag === 'img') {
          flush();
          const src = attribute(element, 'src');
          if (src !== null) out += `![${oneLine(attribute(element, 'alt') ?? '')}](${src})`;
        } else if (tag === 'a') {
          const href = attribute(element, 'href');
          let start = 0;
          scope(
            element,
            () => {
              start = out.length;
              out += '[';
            },
            () => {
              const inner = out.slice(start + 1);
              const text = oneLine(inner);
              if (href === null) {
                // 行き先の無いリンクは、文字だけを残す
                out = out.slice(0, start) + inner;
                return;
              }
              out = `${out.slice(0, start)}[${text}](${href})`;
              const linkText = oneLine(stripImages(text));
              const key = `${linkText}\n${href}`;
              if (!seenLinks.has(key)) {
                seenLinks.add(key);
                links.push({ text: linkText, url: href });
              }
            },
          );
        } else if (tag === 'strong' || tag === 'b') {
          // 太字は残す。日程や締め切りが太字で書かれていることが多い。斜体は捨てる（字面が増えるだけ）
          wrap(element, '**');
        } else if (tag === 'code') {
          if (preDepth === 0) wrap(element, '`');
        } else if (tag === 'pre') {
          scope(
            element,
            () => {
              ensureBlank();
              out += '```\n';
              preDepth += 1;
            },
            () => {
              preDepth -= 1;
              ensureLine();
              out += '```';
              ensureBlank();
            },
          );
        } else if (tag === 'blockquote') {
          let start = 0;
          scope(
            element,
            () => {
              ensureBlank();
              start = out.length;
            },
            () => {
              const inner = out.slice(start).trim();
              out = out.slice(0, start) + inner.replace(/^/gmu, '> ').replace(/^> $/gmu, '>');
              ensureBlank();
            },
          );
        } else if (tag === 'ul' || tag === 'ol') {
          const startAttr = Number(element.getAttribute('start') ?? '1');
          scope(
            element,
            () => {
              listBreak();
              lists.push({
                ordered: tag === 'ol',
                next: Number.isInteger(startAttr) ? startAttr : 1,
              });
            },
            () => {
              lists.pop();
              listBreak();
            },
          );
        } else if (tag === 'li') {
          scope(
            element,
            () => {
              ensureLine();
              const list = lists.at(-1);
              const indent = '  '.repeat(Math.max(lists.length - 1, 0));
              if (list?.ordered === true) {
                out += `${indent}${list.next}. `;
                list.next += 1;
              } else {
                out += `${indent}- `;
              }
            },
            ensureLine,
          );
        } else if (tag === 'dd') {
          scope(
            element,
            () => {
              ensureLine();
              out += ': ';
            },
            ensureLine,
          );
        } else if (tag === 'table') {
          scope(
            element,
            () => {
              ensureBlank();
              table = { row: 0, cells: 0 };
            },
            () => {
              table = null;
              ensureBlank();
            },
          );
        } else if (tag === 'tr') {
          // 表の外の tr（サニタイズは通す）では区切りの行を入れない
          const current = table;
          scope(
            element,
            () => {
              ensureLine();
              out += '|';
              if (current !== null) current.cells = 0;
            },
            () => {
              if (current !== null) {
                // 1 行目の後に区切りを入れて、Markdown の表として読めるようにする
                if (current.row === 0 && current.cells > 0) {
                  out += `\n|${' --- |'.repeat(current.cells)}`;
                }
                current.row += 1;
              }
              ensureLine();
            },
          );
        } else if (tag === 'td' || tag === 'th') {
          let start = 0;
          scope(
            element,
            () => {
              // タグの間の空白（<tr> と <td> の間の改行）を落とす。残すとセルの前の空白が倍になる
              trimTrailingSpaces();
              start = out.length;
            },
            () => {
              // セルの中の段落や改行は表を壊すので、1 行に畳む。| だけでなく \ も逃がす。
              // \ を残すと、元の \| が \\| になり、| がセルの区切りとして読まれる
              const cell = oneLine(out.slice(start)).replace(/[\\|]/gu, '\\$&');
              out = `${out.slice(0, start)} ${cell} |`;
              if (table !== null) table.cells += 1;
            },
          );
        } else {
          // span / time / small などのインライン要素は、文字だけを残す。境目でテキストを
          // 書き出しておく（実体参照を解く単位を要素の境目にそろえるため）
          flush();
          onEndTag(element, flush);
        }
      },
    })
    // **`.on('*')` ではなく文書のハンドラで拾う。** 要素に包まれていない直下のテキストは
    // `*` に当たらない（src/crawler/rewriter.ts）
    .onDocument({
      text(chunk) {
        pending += chunk.text;
      },
    })
    .transform(htmlResponse(html))
    .arrayBuffer();

  flush();
  const markdown = out
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return { markdown, links };
}

/** 画像の記法を alt だけにする。リンクの中の画像も、リンクより先に外せば括弧の対応が崩れない */
function stripImages(markdown: string): string {
  return markdown.replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1');
}

/**
 * 先頭から（fromEnd なら末尾から）count コードポイントを残し、切ったら `…` を付ける。
 * 切るのはコードポイント単位（src/crawler/title.ts と同じく、絵文字のサロゲートペアを割らない）。
 * 配列にするのは 2 × count 単位の窓だけにする（1 コードポイントは UTF-16 で 2 単位まで）。
 * 窓の端でペアが割れても、割れた側は必ず count の外に落ちる
 */
function clip(text: string, count: number, fromEnd = false): string {
  const window = fromEnd ? text.slice(-count * 2) : text.slice(0, count * 2);
  const points = [...window];
  if (window.length === text.length && points.length <= count) return text;
  return fromEnd ? `…${points.slice(-count).join('')}` : `${points.slice(0, count).join('')}…`;
}

/**
 * 属性値は実体参照が解かれないまま来る（src/crawler/recipe-html.ts と同じ）。解かないと
 * href の `&amp;` が URL に残り、alt が `&#x30A2;…` のまま出る（手元の記事で実際に出た）
 */
function attribute(element: Element, name: string): string | null {
  const value = element.getAttribute(name);
  return value === null ? null : decodeEntities(value);
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * Markdown の本文から、語の現れる前後を抜き出す（search_articles の snippet）。どの語も本文に
 * 無いとき（タイトルだけに当たった、HTML の属性値に当たった）は書き出しを返す。
 *
 * リンクと画像は文字（alt）だけにしてから探す。URL を残すと、パーセントエンコードされた
 * URL に当たって読めない snippet になる（手元の記事で実際に出た）
 */
export function snippetOf(markdown: string, terms: string[], radius = 80): string {
  const flat = oneLine(stripImages(markdown).replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1'));
  const lower = flat.toLowerCase();
  let hit = -1;
  for (const term of terms) {
    const index = lower.indexOf(term.toLowerCase());
    if (index !== -1 && (hit === -1 || index < hit)) hit = index;
  }

  if (hit === -1) return clip(flat, radius * 2);
  return clip(flat.slice(0, hit), radius, true) + clip(flat.slice(hit), radius);
}
