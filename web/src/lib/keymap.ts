/**
 * キーバインドの一元定義。
 *
 * 個別のコンポーネントに keydown ハンドラを散らさない（CLAUDE.md）。
 * ヘルプ画面（?）も、押されたキーの判定も、この表 1 つから導く。
 * 表と判定を別々に書くと、ヘルプに載っているのに動かないキーが生まれる。
 *
 * 未実装のマイルストーンのキーはまだ載せない。
 * ヘルプに出ているのに動かない状態を作らないため。
 */

export type Action =
  | 'nextEntry'
  | 'prevEntry'
  | 'nextFeed'
  | 'prevFeed'
  | 'readAllAndNext'
  | 'markUnread'
  | 'refreshFeed'
  | 'setRate'
  | 'togglePin'
  | 'togglePinList'
  | 'openAllPins'
  | 'toggleLinkList'
  | 'openLink'
  | 'pageDown'
  | 'pageUp'
  | 'openOriginal'
  | 'toggleTranslation'
  | 'toggleView'
  | 'bookmarkEntry'
  | 'toggleHelp'
  | 'openSubscriptions'
  | 'unsubscribeFeed'
  | 'closeOverlay';

export type Overlay = 'help' | 'subscriptions' | 'pins' | 'links';

export interface KeyBinding {
  /**
   * KeyboardEvent.key と比較する値。Space は ' '。
   * Shift を伴う文字キーは大文字（Shift+s なら 'S'）や記号（'?'）としてそのまま届くので、
   * 修飾キーの指定は要らない
   */
  key: string;
  /** 同じ key を Shift の有無で分けるときだけ指定する（Space と Shift+Space） */
  shift?: boolean;
  /** ヘルプに出す表記 */
  label: string;
  action: Action;
  description: string;
  /** ヘルプでの並び。同じ値は定義順 */
  group: 'move' | 'read' | 'feed' | 'pin' | 'other';

  /**
   * このキーが開くオーバーレイ。**入口を増やすたびに App.vue の分岐を足さないため**、
   * どれを開くのかはキーの側に持たせる。開いている間に押されたら、同じものなら閉じ、
   * 別のものなら切り替える（ヘルプを読んで m を押した人が、Esc を挟まずに済む）
   */
  overlay?: Overlay;

  /**
   * このオーバーレイの表示中だけ効くキー（o はピン一覧、Enter はリンク一覧）。
   * **外では処理しなかったことにする**（App.vue の handle が false を返す）。処理した
   * ことにすると既定の動作を止めてしまい、フォーカスのあるボタンが Enter で押せなくなる
   */
  within?: Overlay;

  /**
   * キーそのものが引数を兼ねる場合の値（レートの 1–5）。
   * 5 つ別々の Action を作らずに済ませる
   */
  argument?: number;
}

export const KEYMAP: readonly KeyBinding[] = [
  { key: 'j', label: 'j', action: 'nextEntry', description: '次の記事', group: 'move' },
  { key: 'k', label: 'k', action: 'prevEntry', description: '前の記事', group: 'move' },
  { key: 's', label: 's', action: 'nextFeed', description: '次のフィード', group: 'move' },
  { key: 'a', label: 'a', action: 'prevFeed', description: '前のフィード', group: 'move' },
  {
    key: 'S',
    label: 'Shift+S',
    action: 'readAllAndNext',
    description: 'このフィードを全て既読にして次へ',
    group: 'read',
  },
  {
    key: 'u',
    label: 'u',
    action: 'markUnread',
    description: 'この記事を未読に戻す',
    group: 'read',
  },
  {
    key: ' ',
    label: 'Space',
    action: 'pageDown',
    description:
      'スクロール、下端で次の記事、最終記事で次のフィード（一覧モードでは選んだ記事の本文を開く / 閉じる）',
    group: 'read',
  },
  {
    key: ' ',
    shift: true,
    label: 'Shift+Space',
    action: 'pageUp',
    description: '逆方向に同じ（一覧モードでは Space と同じ）',
    group: 'read',
  },
  {
    // 一覧モード（issue #52）。**保存しない。** フィードを移れば、そのフィードの設定
    // （購読管理画面の「一覧」）に戻る。読み方を一度だけ変えたいときのためのもの
    key: 'c',
    label: 'c',
    action: 'toggleView',
    description: 'このフィードの表示を、通常と一覧で一時的に切り替える',
    group: 'read',
  },
  {
    key: 'v',
    label: 'v',
    action: 'openOriginal',
    description: '元記事を新しいタブで開く',
    group: 'read',
  },
  {
    key: 't',
    label: 't',
    action: 'toggleTranslation',
    description: '訳した記事で、訳文と原文を切り替える',
    group: 'read',
  },
  {
    key: 'b',
    label: 'b',
    action: 'bookmarkEntry',
    description: 'この記事を外部ブックマークに送る（投稿画面を新しいタブで開く）',
    group: 'read',
  },
  {
    key: 'p',
    label: 'p',
    action: 'togglePin',
    description: 'この記事をピンする / 外す',
    group: 'pin',
  },
  {
    key: 'z',
    overlay: 'pins',
    label: 'z',
    action: 'togglePinList',
    description: 'ピン一覧を開く / 閉じる',
    group: 'pin',
  },
  {
    key: 'o',
    label: 'o',
    action: 'openAllPins',
    within: 'pins',
    description: 'ピンを全て新しいタブで開く（ピン一覧の表示中）',
    group: 'pin',
  },
  {
    // 一覧の中では j / k / p を読み替える（App.vue の handle）。別のキーを足すと、
    // 記事を読むときと一覧を見るときで指の置き場が変わる
    key: 'l',
    overlay: 'links',
    label: 'l',
    action: 'toggleLinkList',
    description: '記事内のリンク一覧を開く / 閉じる（中では j / k で選び、p でピンする）',
    group: 'pin',
  },
  {
    key: 'Enter',
    label: 'Enter',
    action: 'openLink',
    within: 'links',
    description: '選んだリンクを新しいタブで開く（リンク一覧の表示中）',
    group: 'pin',
  },
  {
    key: 'r',
    label: 'r',
    action: 'refreshFeed',
    description: 'このフィードを今すぐ取得し直す',
    group: 'feed',
  },
  {
    key: 'm',
    overlay: 'subscriptions',
    label: 'm',
    action: 'openSubscriptions',
    description: '購読管理を開く',
    group: 'feed',
  },
  {
    // **消す操作には修飾キーを付ける。** 購読を解除すると既読位置も設定も失われる。
    // Shift+S（全て既読）と同じ考え方で、読み進めるキーからも離してある
    key: 'X',
    label: 'Shift+X',
    action: 'unsubscribeFeed',
    description: 'このフィードの購読を解除する',
    group: 'feed',
  },
  ...([1, 2, 3, 4, 5] as const).map((rate) => ({
    key: String(rate),
    label: String(rate),
    action: 'setRate' as const,
    argument: rate,
    description: `このフィードのレートを ${rate} にする`,
    group: 'feed' as const,
  })),
  {
    key: '?',
    label: '?',
    action: 'toggleHelp',
    overlay: 'help',
    description: 'ヘルプ',
    group: 'other',
  },
  {
    key: 'Escape',
    label: 'Esc',
    action: 'closeOverlay',
    description: 'オーバーレイを閉じる',
    group: 'other',
  },
];

const TEXT_INPUT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/** 入力欄にフォーカスがある間はキーバインドを無効化する（docs/UX.md） */
export function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return TEXT_INPUT_TAGS.has(target.tagName) || target.isContentEditable;
}

/**
 * 読む画面に置いた select が選び終わったときに呼ぶ。
 *
 * **select は選択後もフォーカスを保つ。** 上のとおり入力欄の間はキーバインドを
 * 無効にしているので、返さないと「選んでそのまま j で読み始める」が黙って効かなくなる。
 * オーバーレイ（購読管理）の中は元からキーを分けているので、対象は読む画面だけ。
 */
export function releaseKeyFocus(event: Event): void {
  if (event.target instanceof HTMLElement) event.target.blur();
}

/**
 * KeyboardEvent を Action に落とす。KEYMAP だけを見る。
 *
 * Ctrl / Alt / Meta が付いていたらブラウザ側のショートカットとみなして手を出さない。
 * Shift は、同じ key を分け合う組（Space と Shift+Space）でだけ見る。
 */
export function resolveBinding(event: KeyboardEvent): KeyBinding | null {
  if (event.ctrlKey || event.altKey || event.metaKey) return null;

  // Space は配列によって key が空文字になることがあるので code でも拾う
  const key = event.key === ' ' || event.code === 'Space' ? ' ' : event.key;
  const candidates = KEYMAP.filter((binding) => binding.key === key);

  if (candidates.length <= 1) return candidates[0] ?? null;
  return candidates.find((binding) => (binding.shift ?? false) === event.shiftKey) ?? null;
}

/**
 * 一覧モードのカーソルの行にボタンで出す操作（issue #52）。キーの Action のうち、記事 1 件に
 * 効くもの。**どれもキーが割り当ててあること**（bindingOf で引く。keymap.test.ts で確かめる）
 */
export const SKIM_ACTIONS = [
  'pageDown',
  'togglePin',
  'openOriginal',
  'bookmarkEntry',
  'toggleTranslation',
  'toggleLinkList',
  'markUnread',
] as const satisfies readonly Action[];
export type SkimAction = (typeof SKIM_ACTIONS)[number];

/**
 * その操作に割り当てたキー。画面のボタン（一覧モードの行の操作。issue #52）が、
 * キーと同じ処理（App.vue の handle）を通るために使う。**ボタンの側で処理を書き直さない。**
 * キーとボタンで振る舞いが分かれると、ヘルプに書いた動きとボタンの動きが食い違う。
 * 同じ操作に複数のキーがあれば最初の 1 つ（Space と Shift+Space なら Space）
 */
export function bindingOf(action: Action): KeyBinding {
  const binding = KEYMAP.find((candidate) => candidate.action === action);
  if (binding === undefined) throw new Error(`${action} にキーが割り当てられていない`);
  return binding;
}

export const GROUP_LABELS: Record<KeyBinding['group'], string> = {
  move: '移動',
  read: '読む',
  pin: 'ピン',
  feed: 'フィード',
  other: 'その他',
};
