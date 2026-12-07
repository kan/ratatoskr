<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import BottomBar from '@/components/BottomBar.vue';
import EntryReader from '@/components/EntryReader.vue';
import FeedList from '@/components/FeedList.vue';
import { confirmUnsubscribe, folderLabel, isStalled } from '@/lib/subscriptions';
import HelpOverlay from '@/components/HelpOverlay.vue';
import LinkList from '@/components/LinkList.vue';
import PinList from '@/components/PinList.vue';
import SkimList from '@/components/SkimList.vue';
import SubscriptionManager from '@/components/SubscriptionManager.vue';
import { bookmarkTemplate, bookmarkUrl } from '@/lib/bookmark';
import { pendingSubscription } from '@/lib/bookmarklet';
import { showUnread } from '@/lib/favicon';
import {
  bindingOf,
  isTextInput,
  releaseKeyFocus,
  resolveBinding,
  type KeyBinding,
  type Overlay,
} from '@/lib/keymap';
import { linkRowsOf, linksIn, type LinkRow } from '@/lib/links';
import { shownText } from '@/lib/translation';
import { hasSeenHelp, markHelpSeen } from '@/lib/prefs';
import { toggleTheme, useTheme } from '@/lib/theme';
import { httpHref } from '@/lib/url';
import { useCompact } from '@/lib/viewport';
import type { Pin } from '@shared/types';
import { useEntriesStore } from '@/stores/entries';
import { useFeedsStore } from '@/stores/feeds';
import { useOutboxStore } from '@/stores/outbox';
import { usePinsStore } from '@/stores/pins';
import { useReadingStore } from '@/stores/reading';
import { useSessionStore } from '@/stores/session';

/**
 * キー入力の受け口はここ 1 箇所だけ。個別のコンポーネントに keydown を散らさない
 * （CLAUDE.md）。押されたキーは keymap.ts が Action に落とし、ここは Action に
 * 対する処理だけを書く。
 */
const feeds = useFeedsStore();
const entriesStore = useEntriesStore();
const pins = usePinsStore();
const reading = useReadingStore();
const outbox = useOutboxStore();
const session = useSessionStore();

const reader = ref<InstanceType<typeof EntryReader> | null>(null);
const linkList = ref<InstanceType<typeof LinkList> | null>(null);

/**
 * 訳した記事で原文を出しているか（issue #42。t キー）。**記事を移ったら訳文に戻す。**
 * 既定はフィードの設定（訳すと決めたなら訳文）で、原文はその記事だけ覗くもの。
 * カーソルは持たない（不変条件 2）。出し分けは表示の都合なのでここに置く
 */
const showOriginal = ref(false);
watch(
  () => feeds.currentEntry?.id,
  () => (showOriginal.value = false),
);
const shownCurrent = computed(() =>
  feeds.currentEntry === null ? null : shownText(feeds.currentEntry, showOriginal.value),
);
const showingTranslation = computed(() => shownCurrent.value?.translated === true);
/**
 * 一覧モード（issue #52）。**表示を差し替えるだけで、カーソルは stores/feeds.ts が持ったまま**
 * （不変条件 2）。一覧の行はカーソルの記事を描いているだけなので、既読の進み方も
 * 1 件ずつ読むときと同じ（カーソルが乗った行まで進む）。
 *
 * c で一時的に切り替えた分（viewFlipped）は覚えない。**フィードを移ったら設定に戻す。**
 * 本文を開いている記事は id で持つ（expandedId）。カーソルが行を移れば id が合わなく
 * なるので、閉じる操作は要らない
 */
const viewFlipped = ref(false);
const expandedId = ref<number | null>(null);
const expanded = computed(
  () => expandedId.value !== null && expandedId.value === feeds.currentEntry?.id,
);

function toggleExpanded(): void {
  expandedId.value = expanded.value ? null : (feeds.currentEntry?.id ?? null);
}

// 行を移って戻ったときに開き直さないよう、移った時点で忘れる。行を押して移った
// ときは（selectSkimRow）、移った先の id が入っているので消さない
watch(
  () => feeds.currentEntry?.id,
  (id) => {
    if (expandedId.value !== id) expandedId.value = null;
  },
);
// 設定そのものを変えたとき（購読管理画面の「一覧」）も戻す。残すと、一覧を入れた直後に
// 通常の表示が出るような、選んだのと逆の画面になる
watch(
  () => [feeds.currentFeed?.id, feeds.currentFeed?.view],
  () => (viewFlipped.value = false),
);
const listMode = computed(() => {
  const feed = feeds.currentFeed;
  return feed !== null && !feeds.finished && (feed.view === 'list') !== viewFlipped.value;
});

/**
 * 一覧のカーソルの無い行を押した。そこへ移り、open なら本文も開く（スマホの行のタップ）。
 * マウスでは移るだけ（SkimList.vue の onPress）
 */
function selectSkimRow(entryId: number, open: boolean): void {
  feeds.selectEntry(entryId);
  // 移れなかった（一覧と手元の並びがずれた瞬間に押した）なら、開いている本文に触らない
  if (feeds.currentEntry?.id !== entryId) return;
  expandedId.value = open ? entryId : null;
}

const readerEntry = computed(() => {
  const entry = feeds.currentEntry;
  const shown = shownCurrent.value;
  if (entry === null || shown === null || !shown.translated) return entry;
  return { ...entry, title: shown.title, body: shown.body };
});

/**
 * 狭い画面では記事ビューが既定で、フィード一覧はヘッダから開く引き出しになる
 * （docs/UX.md「画面構成（スマホ）」）。左ペインを常に出しておける幅が無いため。
 */
const compact = useCompact();
const drawerOpen = ref(false);

/**
 * 画面のテーマ。初期値だけシステム設定に従い、一度切り替えたら覚える（lib/theme.ts）。
 * キーは割り当てない（読み始める前に一度決めれば済む。docs/UX.md のキー表の基準）
 */
const theme = useTheme();

/** 押すと何が起きるか。アイコンだけでは向きが伝わらないので文字でも持つ */
const themeAction = computed(() =>
  theme.value === 'dark' ? 'ライトテーマに切り替える' : 'ダークテーマに切り替える',
);

function switchTheme(event: Event): void {
  toggleTheme();
  // 押した後もフォーカスが残ると、Space が本文送りではなくこのボタンに効く
  releaseKeyFocus(event);
}

// 画面が広くなったら引き出しは用済み。左ペインが常に出る側に切り替わるので、
// 開いたままにしておくと重なりだけが残る
watch(compact, (narrow) => {
  if (!narrow) drawerOpen.value = false;
});

/** 一覧から記事を選んだら引き出しは閉じる。一覧は移動手段であって選択画面ではない */
function selectEntryIn(feedId: number, entryId: number): void {
  feeds.selectEntryIn(feedId, entryId);
  drawerOpen.value = false;
}

/**
 * オーバーレイを開く。入口はキーとボタンの両方にあるので 1 箇所に集める。
 *
 * **開く前に引き出しを畳む。対象は問わない。** 狭い画面の引き出しは不透明で、
 * オーバーレイより手前に出る（引き出しが z-20、オーバーレイが z-10）。
 * 畳まないと、どれを開いても開いたことに気付けない
 */
function openOverlay(name: Overlay): void {
  drawerOpen.value = false;
  activeOverlay.value = name;
}

/**
 * いま開けるか。**リンク一覧は出している記事が無ければ開かない**（読み終えた画面では
 * 一覧の元になる記事が無い。ピンや v と同じく、見えていない記事には効かせない）
 */
function canOpen(name: Overlay): boolean {
  return name !== 'links' || shownEntry.value !== null;
}

function openManager(): void {
  openOverlay('subscriptions');
}

/**
 * ブックマークレットから渡された購読先（issue #4）。購読管理に渡してその場で登録させる。
 *
 * **アドレス欄からは消す。** 残したまま再読み込みされると、同じ URL をもう一度
 * 登録しに行くことになる（サーバ側は重複を弾くが、押した覚えのない知らせが出る）
 */
const pendingUrl = ref<string | null>(null);

function takePendingSubscription(): void {
  const url = pendingSubscription(window.location.search);
  if (url === null) return;

  pendingUrl.value = url;
  openManager();
  window.history.replaceState(null, '', window.location.pathname);
}

// オーバーレイは「いま何が開いているか」で持つ。ピン一覧（M6）が増えたときに
// 表示中フラグを増やさずに済ませるため
const activeOverlay = ref<Overlay | null>(null);

/**
 * 記事ビューが何かの下に隠れているか。**覆う UI を増やしたらここに足す。**
 * 漏れると、その裏でカーソルが動いたときに表示していない記事が既読になる
 * （stores/feeds.ts の covered）。
 */
const readerCovered = computed(
  () => (compact.value && drawerOpen.value) || activeOverlay.value !== null,
);

// sync で流すのは、既読を進める側（stores/feeds.ts）が sync だから。
// 既定の flush だと「引き出しを閉じた直後」の既読だけ 1 tick 遅れる
watch(readerCovered, (hidden) => feeds.setCovered(hidden), { immediate: true, flush: 'sync' });

// 未読の有無をタブのアイコンに出す（issue #7）。バックグラウンドに回っていても
// 定期同期で未読が増えるので、そこで気付けるようにするのが目的。
//
// **起動が済むまでは触らない。** 手元を読み出す前は未読 0 なので、そのまま当てると
// 起動のたびにアイコンが一度沈み、ホーム画面に追加した場合はバッジも消えて付き直す
watch(
  [() => session.phase, () => feeds.totalUnread],
  ([phase, unread]) => {
    if (phase !== 'booting') showUnread(unread);
  },
  { immediate: true },
);

/**
 * ヘッダに出すフィード名と現在位置。**読み始める前と読み終えた後は出すものが無い。**
 * 記事を出していないのに名前と位置が残ると、読み終えた画面が「まだ夕刊の 1/1 を
 * 読んでいる」と言っていることになる（左ペインの印を消すのと同じ理由）
 */
const feedTitle = computed(() => feeds.readingFeed?.title ?? '');
const position = computed(() =>
  feeds.readingFeed === null ? '' : `(${feeds.entryIndex + 1}/${feeds.entryCount})`,
);

/**
 * 記事を出せないときの文言。**背景取得が終わるまでは「無い」と断定しない。**
 * 初回起動は手元が空で、サーバが未読と言っているフィードの記事も後から届く（issue #10）
 */
const emptyLabel = computed(() =>
  session.phase === 'ready' || session.error ? '未読の記事がありません' : '読み込み中…',
);

/** いま読んでいる記事にピンが立っているか。本文の見出しの目印に使う */
/**
 * 画面に出している記事。**読み終えた画面では、カーソルが残っていても null。**
 * ピン・開く・ブクマはこれを対象にする。カーソルの記事を使うと、読み終えた画面で
 * 押したキーが見えていない記事に効く（issue #28）
 */
const shownEntry = computed(() => (feeds.finished ? null : feeds.currentEntry));

/**
 * 元記事として開く URL（ボトムバーの「開く」と v）。**href に入れるので http / https に限る。**
 * javascript: を入れると、押したときにこの画面の中で実行される
 */
const shownEntryHref = computed(() => {
  const url = shownEntry.value?.url;
  return url ? httpHref(url) : null;
});

const currentPinned = computed(() => {
  const url = shownEntry.value?.url;
  return url !== null && url !== undefined && pins.has(url);
});

/**
 * 一覧モードのカーソルの行のボタンの状態（issue #52）。p と u が見るものと同じ判定にする。
 * ピンは記事の URL のピンだけ（行の 📌 は記事内のリンクのピンでも立つ）
 */
const skimActionState = computed(() => ({
  urlPinned: currentPinned.value,
  unread: shownEntry.value !== null && entriesStore.forcedUnread.has(shownEntry.value.id),
}));

/**
 * 画面に出している記事のリンク一覧の行（issue #32）。先頭が「この記事」。
 * 本文のリンクは、描画済みの本文から EntryReader が拾ったもの（lib/links.ts の linksIn）。
 *
 * **一覧モード（issue #52）では本文を描いていないことがある**（行を開くまで）ので、本文を
 * その場で読み解く。DOMParser の文書は画面に繋がらず、画像も取りに行かない。
 * リンク一覧を開いたときにだけ計算される（LinkList が使うまで評価されない）
 */
const linkRows = computed(() => {
  const entry = shownEntry.value;
  if (entry === null) return [];
  if (!listMode.value) return linkRowsOf(entry, reader.value?.links ?? []);
  const body = shownText(entry, showOriginal.value).body;
  return linkRowsOf(entry, linksIn(new DOMParser().parseFromString(body, 'text/html'), entry.url));
});

/**
 * 取得が止まったフィードがあるか（M9）。
 *
 * 知らせの本体は左ペインの頭に出す（FeedList）。ただし狭い画面ではその左ペインが
 * 引き出しの中なので、開くまで気付けない。**入口に印だけ出す。**
 * 読む場所は邪魔せず、しかし放っておくと記事が増えないままになるのを防ぐ
 */
const stalledCount = computed(() => feeds.shownFeeds.filter(isStalled).length);

/**
 * 境界にいるか（docs/UX.md「境界でのボタン変化」）。ボタンの位置は動かさず、
 * ラベルだけがここで変わる。j / k と同じで、押す側は境界を意識しなくてよい
 */
const atFirstEntry = computed(() =>
  // 読み終えた画面から戻る先は、直前に出していた記事（同じフィード）。それが無い
  // （起動時点で未読が無かった）ときは前のフィードへ戻る。stores/feeds.ts の prevEntry
  feeds.finished ? feeds.currentEntry === null : feeds.entryIndex <= 0,
);
const atLastEntry = computed(() => feeds.finished || feeds.entryIndex >= feeds.entryCount - 1);

/** 手動更新やピンのように、画面が変わらないことのある操作の結果を出す場所 */
const notice = ref<string | null>(null);

/** ログインし直す唯一の道はナビゲーション要求（stores/session.ts） */
function reloadForLogin(): void {
  window.location.reload();
}

function notify(message: string): void {
  notice.value = message;
}

// 知らせは短く出すだけのもの（docs/UX.md「トーストで短く通知する」）。
// 次の記事に移ったら消す。読んでいる間ずっと出ていると本文の場所を食う
watch(
  () => feeds.currentEntry?.id,
  () => {
    notice.value = null;
  },
);

/**
 * 押されたキーを処理する。処理したかどうかを返す。
 *
 * 返り値で preventDefault の要否を分けるのは、購読管理のようなフォーム UI を
 * 開いている間にブラウザ既定の操作（Space でのボタン押下、Tab 移動）を
 * 奪わないため。読んでいる間は Space を必ず横取りする（既定のスクロールと衝突する）。
 */
function handle(binding: KeyBinding): boolean {
  // オーバーレイを開いている間は、閉じる操作とその画面自身の操作だけを受け付ける
  if (activeOverlay.value !== null) {
    if (handleInOverlay(activeOverlay.value, binding)) return true;
    // 別のオーバーレイの入口なら切り替える。**Esc を挟ませない。** 初回起動で
    // 自動で開くヘルプに m が載っている以上、そこから 1 打で行けないと嘘になる
    if (binding.overlay !== undefined && binding.overlay !== activeOverlay.value) {
      if (canOpen(binding.overlay)) {
        closeOverlay();
        openOverlay(binding.overlay);
      }
      return true;
    }
    if (binding.action !== 'closeOverlay' && binding.overlay === undefined) return false;
    closeOverlay();
    return true;
  }

  // オーバーレイの中でだけ効くキー（keymap.ts の within）。外では処理しなかったことにする。
  // o はピン一覧の外で誤爆するとタブが大量に開き、Enter は止めるとボタンが押せなくなる
  if (binding.within !== undefined) return false;

  // どれを開くのかはキーの側が持つ（keymap.ts の overlay）。入口ごとに分岐を足さない
  if (binding.overlay !== undefined) {
    if (canOpen(binding.overlay)) openOverlay(binding.overlay);
    return true;
  }

  switch (binding.action) {
    case 'nextEntry':
      feeds.nextEntry();
      break;
    case 'prevEntry':
      feeds.prevEntry();
      break;
    case 'nextFeed':
      feeds.nextFeed();
      break;
    case 'prevFeed':
      feeds.prevFeed();
      break;
    case 'readAllAndNext':
      feeds.readAllAndNext();
      break;
    case 'markUnread':
      feeds.markCurrentUnread();
      break;
    case 'setRate':
      // キーそのものが値を兼ねる（1–5）。並びはその場で組み替わる
      if (binding.argument !== undefined) feeds.setRate(binding.argument);
      break;
    case 'refreshFeed':
      refreshCurrentFeed();
      break;
    case 'togglePin':
      togglePin();
      break;
    case 'pageDown':
      // 一覧モードでは、選んだ記事の本文をその行の下に開く / 閉じる（issue #52）
      if (listMode.value) toggleExpanded();
      // 下端に着いていたら記事送りに変わる。境界の判断は読み手が持つ（docs/UX.md）
      else if (!reader.value?.pageDown()) feeds.nextEntry();
      break;
    case 'pageUp':
      if (listMode.value) toggleExpanded();
      else if (!reader.value?.pageUp()) pageUpToPrevEntry();
      break;
    case 'toggleView':
      if (feeds.currentFeed !== null && !feeds.finished) viewFlipped.value = !viewFlipped.value;
      break;
    case 'openOriginal':
      openOriginal();
      break;
    case 'toggleTranslation':
      showOriginal.value = !showOriginal.value;
      break;
    case 'bookmarkEntry':
      bookmarkCurrentEntry();
      break;
    case 'unsubscribeFeed': {
      // 読んでいるフィードが対象。確認と後始末は左ペインのボタンと同じ経路を通る
      const current = feeds.currentFeed;
      if (current !== null) unsubscribeFeed(current.id);
      break;
    }
    case 'closeOverlay':
      break;
  }
  return true;
}

/**
 * 逆送りは前の記事の**末尾**に着地する。先頭に着地すると、そのままもう一度押した時に
 * 本文を読み返せずに更に前へ飛んでしまう（docs/UX.md「Shift+Space は上方向に同じ挙動」）
 */
function pageUpToPrevEntry(): void {
  const before = feeds.currentEntry?.id ?? null;
  // 読み終えた画面から戻るときは、カーソルが動かないまま記事が出る（stores/feeds.ts の
  // prevEntry）。それでも逆送りなので末尾に着地させる
  const wasFinished = feeds.finished;
  feeds.prevEntry();
  if (feeds.finished || (!wasFinished && feeds.currentEntry?.id === before)) return;
  void nextTick().then(() => reader.value?.scrollToBottom());
}

/** リロードが走っている間。押しっぱなしで往復を積み上げさせない */
const reloading = ref(false);

/**
 * リロードを押せるか。
 *
 * **起動の取得が走っている間は押させない。** その間は sync が叩かずに戻ってくるので
 * （stores/session.ts）、押せてしまうと「叩けなかった」を全てセッション切れとして
 * 知らせることになる。起動中は同じものを待っているだけなので、押す意味も無い
 */
const canReload = computed(() => !reloading.value && session.phase !== 'booting');

/**
 * 新着を確かめる（ヘッダと読み終えた画面のボタン）。
 *
 * **叩くのはサーバとの差分同期だけで、相手のサイトへは取りに行かない。**
 * クロールは cron が 5 分ごとに回している（docs/DESIGN.md）。押すたびに全購読を
 * 取りに行かせると、押してから数十秒動かない画面を見せることになる。
 * 「いま出ていないだけで、もう手元に来ていないか」を確かめるための操作。
 */
function reload(event: Event): void {
  releaseKeyFocus(event);
  // ボタンは disabled になるが、その描画が届く前に 2 発目が来ることはある
  if (!canReload.value) return;

  reloading.value = true;
  // 読み終えた画面へ移すのは**新着が 1 件も無かったときだけ**（理由は
  // stores/feeds.ts の finishIfNothingUnread）。届いた新着には座り直すが
  // （applyServerState）、**座った記事はその場で既読になる**ので、届いた後に
  // 未読の有無を見ると開いたばかりの記事を読み終えた扱いにしてしまう。
  // null（セッション切れ）は、無いことを確かめていないので同じく動かさない
  void notifyFetched(
    session.sync().then((added) => {
      if (added === 0) feeds.finishIfNothingUnread();
      return added;
    }),
  ).finally(() => {
    reloading.value = false;
  });
}

/**
 * 取得の結果を知らせる。リロード（差分同期）と r（フィード単位の取り直し）で共通。
 *
 * どちらも押しても画面が変わらないことのある操作で、出す文言も同じなので 1 箇所に置く。
 * 片方だけ直すと、同じことをする 2 つのボタンが違う言い方をするようになる。
 *
 * **失敗は握りつぶさない**（CLAUDE.md）。
 */
function notifyFetched(fetching: Promise<number | null>): Promise<void> {
  notify('取得中…');
  return fetching
    .then((added) => {
      // 叩けなかったときは黙って「新着は無かった」と言わない。押せるのは起動が
      // 済んだ後だけなので（canReload）、ここに来る null はセッション切れだけ。
      // 帯が出ていて、そちらにしか手立てが無い（stores/session.ts の sync）
      if (added === null) notify('ログインし直すまで新しい記事は届かない');
      else notify(added === 0 ? '新着は無かった' : `${added} 件の新着を取得した`);
    })
    .catch((err: unknown) => {
      notify(`更新に失敗した: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * 手動更新（r）。ここだけはサーバの応答を待つが、待つのは取得の結果であって
 * 記事送りではない。押した直後の操作は妨げない（await を待たずに戻る）。
 *
 * こちらは**相手のサイトへ取りに行く**。手元に来ている分を確かめるだけの
 * リロード（reload）とは別物で、対象もいま読んでいるフィード 1 本に限る。
 */
function refreshCurrentFeed(): void {
  const id = feeds.currentFeed?.id;
  if (id === undefined) return;

  void notifyFetched(session.refresh(id));
}

/**
 * 左ペインからの購読解除（issue #2）。
 *
 * 記事を読んでいる最中に「もう要らない」と判断したとき、購読管理を開かずに済ませる。
 * 解除後の後始末は既存の経路が持っている。stores/session の unsubscribe がサーバと手元を片付け、
 * stores/feeds の dropFeed が読んでいたフィードだったら次の未読へ逃がす。
 */
function unsubscribeFeed(id: number): void {
  const feed = feeds.feeds.find((candidate) => candidate.id === id);
  if (feed === undefined || !confirmUnsubscribe(feed)) return;

  session
    .unsubscribe(id)
    .then(() => {
      notify('購読を解除した');
    })
    .catch((err: unknown) => {
      notify(`解除に失敗した: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * ピンを付ける / 外す（p）。**記事は切り替えない**（docs/UX.md）。
 * 押したことが分かるよう、短い知らせだけ出す。
 */
function togglePin(): void {
  const entry = shownEntry.value;
  if (entry?.url) togglePinOf({ entryId: entry.id, title: entry.title, url: entry.url });
}

/**
 * 記事のピンとリンクのピン（issue #32）で共通。置き場は 1 つで、ピンの同一性は url
 * （stores/pins.ts）。`entryId` はどちらも表示中の記事
 */
function togglePinOf(target: { entryId: number; title: string; url: string }): void {
  // 外すのは見えているピンだけ。隠しているピン（issue #23）は立て直す側に回る
  const existing = pins.findShown(target.url);
  if (existing !== undefined) {
    removePin(existing);
    return;
  }

  const added = pins.addLink(
    target,
    Math.floor(Date.now() / 1000),
    feeds.currentFeed?.nsfw ?? false,
  );
  if (added === null) return;
  outbox.queuePin(added.entryId, added.title, added.url, added.nsfw);
  notify('ピンした');
}

function removePin(pin: Pin): void {
  pins.remove(pin.url);
  outbox.queueUnpin(pin.id, pin.url);
}

/**
 * オーバーレイの中の操作。開いている画面に応じて振り分ける。
 *
 * @returns 処理したか。false なら通常のオーバーレイの扱い（切り替え・閉じる）に回す
 */
function handleInOverlay(overlay: Overlay, binding: KeyBinding): boolean {
  if (overlay === 'pins' && binding.action === 'openAllPins') {
    openAllPins();
    return true;
  }
  return overlay === 'links' && handleInLinkList(binding);
}

/**
 * リンク一覧を開いている間のキー（issue #32）。**j / k / p は読み替える。**
 * 一覧のためにキーを足すと、読むときと一覧を見るときで指の置き場が変わる。
 */
function handleInLinkList(binding: KeyBinding): boolean {
  const list = linkList.value;
  if (list === null) return false;

  switch (binding.action) {
    case 'nextEntry':
      list.move(1);
      return true;
    case 'prevEntry':
      list.move(-1);
      return true;
    case 'openLink': {
      // Tab でリンクやボタンにフォーカスを移していたら、その既定の動作に任せる。
      // 横取りすると、閉じるボタンの上で押した Enter が別のリンクを開く
      if (isActivatable(document.activeElement)) return false;
      // 開いても一覧は閉じない。紹介先が複数ある記事で、続けて次の行を開いたり
      // ピンしたりできるように。ピンにも既読にも触らない（v と同じ扱い）
      const row = list.selected();
      if (row !== null) {
        openDetached(row.url);
        reading.logLink(row.url);
      }
      return true;
    }
    case 'togglePin': {
      const row = list.selected();
      if (row !== null) toggleLinkPin(row);
      return true;
    }
    default:
      return false;
  }
}

function isActivatable(el: Element | null): boolean {
  return el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement;
}

/**
 * 一覧の行をピンする / 外す。「この記事」は p と同じ（記事のピン）。
 * 左ペインの目印は元の記事の id でも引く（stores/pins.ts の isMarked）
 */
function toggleLinkPin(row: LinkRow): void {
  const entry = shownEntry.value;
  if (entry === null) return;

  // 見出しが空だと、サーバは**記事の**本文の書き出しで埋める（src/api/pins.ts）。
  // リンクのピンでそれをされると、一覧の見出しと開く先が食い違う。URL を見出しにする。
  // 「この記事」は p と同じ見出し（空なら書き出しで埋めるのが正しい）
  const title = row.self ? entry.title : row.text || row.url;
  togglePinOf({ entryId: entry.id, title, url: row.url });
}

/**
 * ピンを全て新しいタブで開く（o）。ピン一覧の表示中だけ効く。
 *
 * ブラウザは 1 回の操作で開ける新しいタブを 1 つに絞ることがある。
 * **開けたものだけをピンから外す。** 全部消してからブロックに気付くと、
 * 「後で処理する」控えが取り返しなく失われる。
 */
function openAllPins(): void {
  // 一覧に出ているものだけ。隠しているピン（issue #23）まで開かない
  const opening = [...pins.shown];
  const blocked: Pin[] = [];

  for (const pin of opening) {
    if (openTab(pin.url)) removePin(pin);
    else blocked.push(pin);
  }

  if (blocked.length === 0) {
    if (opening.length > 0) notify(`${opening.length} 件をタブで開いた`);
    closeOverlay();
    return;
  }

  // 残った分を個別に開けるよう、一覧は閉じない
  notify(
    `${opening.length - blocked.length} 件を開いた。${blocked.length} 件はブラウザにブロックされた（ポップアップを許可すると全て開ける）`,
  );
}

/**
 * 新しいタブで開く。**開けたかどうかを返す。**
 *
 * noopener を付けて開くと、ブロックされていなくても戻り値が null になる（仕様）。
 * 判定したいので付けずに開き、開いた直後に opener を切る。
 * 参照を渡したままにすると、開いた先から元のタブを操作されうる
 */
function openTab(url: string): boolean {
  const opened = window.open(url, '_blank');
  if (opened === null) return false;
  opened.opener = null;
  return true;
}

/**
 * 開けたかを知る必要の無いものを開く（v とリンク一覧）。openTab は使わない。
 * こちらは noreferrer まで付けて相手に渡す情報を減らせる
 * （noreferrer を付けると戻り値が null になり、開けたかの判定はできなくなる）
 */
function openDetached(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** 元記事を開く（v） */
function openOriginal(): void {
  // バーの「開く」と同じ URL に限る。押す場所で開けたり開けなかったりしないように
  const url = shownEntryHref.value;
  if (url === null) return;
  openDetached(url);
  reading.logOpen();
}

/**
 * 外部ブックマークの投稿画面を新しいタブで開く（issue #22）。
 *
 * @returns 開けたか。**開けなかったときは知らせまで済ませる。** 黙っていると、
 *   押したのに何も起きないようにしか見えない
 */
function openBookmark(url: string, title: string): boolean {
  const target = bookmarkUrl(bookmarkTemplate(), url, title);
  if (target === null) {
    notify('この記事の URL はブックマークに送れない');
    return false;
  }
  if (!openTab(target)) {
    notify('ブラウザにブロックされた（ポップアップを許可すると開ける）');
    return false;
  }
  return true;
}

/** 読んでいる記事を送る（b）。記事は切り替えない。ピンにも既読にも触らない */
function bookmarkCurrentEntry(): void {
  const entry = shownEntry.value;
  if (entry === null) return;
  // URL を配らないフィードの記事。黙って戻ると、押したのに何も起きないように見える
  if (entry.url === null) notify('この記事には URL が無いので、ブックマークに送れない');
  else openBookmark(entry.url, entry.title);
}

/**
 * ピンを送る（ピン一覧の各行）。**開けたときだけピンから外す。** o と同じく
 * 「後で処理する」を消化したということで、開けなかった分は控えのまま残す
 */
function bookmarkPin(pin: Pin): void {
  if (openBookmark(pin.url, pin.title)) removePin(pin);
}

function onKeydown(event: KeyboardEvent): void {
  if (isTextInput(event.target)) return;
  // 押されたキーは読んでいる最中の操作として数える（issue #43。stores/reading.ts）
  reading.activity();
  const binding = resolveBinding(event);
  if (binding === null) return;
  // Space の既定のスクロールと衝突させないため、処理したものだけを止める
  if (handle(binding)) event.preventDefault();
}

/** 閉じ方（Esc / ? / 背景クリック）に依らず「見た」ことを記録する */
function closeOverlay(): void {
  if (activeOverlay.value === 'help') markHelpSeen();
  activeOverlay.value = null;
  // 閉じたら渡された URL も落とす。残すと、次に購読管理を開いた時点で
  // 押した覚えのない登録がもう一度飛ぶ（m で開き直すと 2 打で起きる）
  pendingUrl.value = null;
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  // キーボード前提の UI なので、知らないと何もできない。初回だけ自動で開く
  if (!hasSeenHelp()) activeOverlay.value = 'help';
  // 購読の依頼が載っていればそちらを優先する（ヘルプを見に来たのではない）
  takePendingSubscription();
  void session.boot();
});

onUnmounted(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <!--
    広い画面は左ペイン + 記事の 2 列（docs/UX.md「画面構成（PC）」）。
    狭い画面は記事ビューだけを出し、フィード一覧はヘッダから開く
    （docs/UX.md「画面構成（スマホ）」）
  -->
  <div
    class="h-dvh bg-white text-neutral-900 md:grid md:grid-cols-[18rem_1fr] dark:bg-neutral-950 dark:text-neutral-100"
    :data-booted="session.booted || undefined"
  >
    <!--
      狭い画面では記事ビューに重ねる引き出しにする。開いていない間は組み立てない
      （記事送りのたびに、見えていない一覧の再描画に付き合わされないように）
    -->
    <FeedList
      v-if="!compact || drawerOpen"
      :class="compact ? 'fixed inset-0 z-20 bg-white dark:bg-neutral-950' : ''"
      :feeds="feeds.visibleFeeds"
      :current-feed-id="feeds.readingFeed?.id ?? null"
      :current-entry-id="feeds.readingFeed === null ? null : (feeds.currentEntry?.id ?? null)"
      :entries-of="feeds.entriesFor"
      :pinned-urls="pins.shownUrls"
      :is-pinned="pins.isMarked"
      :compact="compact"
      :stalled-count="stalledCount"
      :folders="feeds.folders"
      :folder="feeds.folder"
      @select-entry="selectEntryIn"
      @manage="openManager"
      @pins="openOverlay('pins')"
      @unsubscribe="unsubscribeFeed"
      @close="drawerOpen = false"
      @select-folder="feeds.setFolder"
    />

    <main class="flex h-dvh flex-col overflow-hidden">
      <p
        v-if="session.error && !session.signedOut"
        class="shrink-0 bg-amber-100 px-3 py-1 text-xs text-amber-900 dark:bg-amber-900 dark:text-amber-100"
      >
        サーバに繋がらないので手元のデータで表示している: {{ session.error }}
      </p>
      <!--
        Access のセッション切れ（issue #7）。**繋がらないのとは分けて出す。**
        こちらは待っても直らず、ログインし直す以外に手が無い。
        隠れている間に済ませる場合もあるが（stores/session.ts）、
        読んでいる最中は本人に押させる
      -->
      <p
        v-if="session.signedOut"
        class="flex shrink-0 items-center gap-3 bg-amber-100 px-3 py-1 text-xs text-amber-900 dark:bg-amber-900 dark:text-amber-100"
        data-testid="signed-out"
      >
        <span>ログインの期限が切れた。読み込み直すまで新しい記事は届かない</span>
        <button type="button" class="font-bold hover:underline" @click="reloadForLogin">
          読み込み直す
        </button>
      </p>
      <p
        v-if="session.localError"
        class="shrink-0 bg-amber-100 px-3 py-1 text-xs text-amber-900 dark:bg-amber-900 dark:text-amber-100"
        data-testid="local-error"
      >
        {{ session.localError }}
      </p>
      <p
        v-if="notice"
        class="shrink-0 bg-neutral-200 px-3 py-1 text-xs text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
        data-testid="notice"
      >
        {{ notice }}
      </p>

      <!--
      現在位置はヘッダに固定する。本文と一緒にスクロールして消えないように。

      **どの状態でも出す。** 読み終えた画面や購読ゼロの画面で消すと、狭い画面では
      一覧を開く ☰ が、どの画面でもテーマの選択が、画面上から無くなる
      -->
      <header
        class="flex shrink-0 items-center border-b border-neutral-300 text-xs text-neutral-500 dark:border-neutral-700"
        data-testid="position"
      >
        <!--
          狭い画面ではヘッダ全体がフィード一覧の入口になる（docs/UX.md）。
          **指で押す前提の大きさにする。** 文字は本文と同じ列に並ぶ情報なので
          小さくしてあったが、それだと実機で狙いづらい
        -->
        <button
          v-if="compact"
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-3 text-left text-sm"
          data-testid="open-feed-list"
          @click="drawerOpen = true"
        >
          <span aria-hidden="true" class="text-lg leading-none">☰</span>
          <span
            v-if="stalledCount > 0"
            class="text-amber-700 dark:text-amber-500"
            data-testid="stalled-mark"
            title="取得が止まっているフィードがある"
            >!</span
          >
          <span class="truncate">{{ feedTitle }}</span>
          <span class="ml-auto shrink-0 tabular-nums">{{ position }}</span>
        </button>
        <span v-else class="min-w-0 flex-1 truncate px-6 py-1.5">
          {{ position }} {{ feedTitle }}
        </span>
        <!--
          新着を確かめる。**テーマの左に置く。** どちらも読む操作ではないので、
          右上に並べて読む場所から離す。**r（手動更新）とは別物で、こちらは
          サーバとの差分同期だけを叩く**（相手のサイトへ取りに行くのはフィード単位の r）
        -->
        <button
          type="button"
          class="shrink-0 self-stretch px-3 text-base leading-none text-neutral-500 hover:text-neutral-900 disabled:text-neutral-300 dark:hover:text-neutral-100 dark:disabled:text-neutral-700"
          data-testid="reload"
          :disabled="!canReload"
          title="新着を確かめる"
          aria-label="新着を確かめる"
          @click="reload"
        >
          ⟳
        </button>
        <!--
          テーマの切り替え。**画面の右上に置く。** 読む操作ではないので目立たせず、
          しかし探すときに迷わない場所に固定する（購読管理と同じ考え方）。
          出すのは**切り替えた先**の印で、いまの状態ではない（押して何になるかが要る）
        -->
        <button
          type="button"
          class="shrink-0 self-stretch px-3 text-base leading-none text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100"
          data-testid="theme-toggle"
          :title="themeAction"
          :aria-label="themeAction"
          @click="switchTheme"
        >
          {{ theme === 'dark' ? '☀' : '☾' }}
        </button>
      </header>

      <!--
        **読み終えたときは範囲も明かす。** フォルダで絞っていると、範囲の外に未読が
        残っていても「全て読み終えた」としか読めない。狭い画面では絞り込みの表示が
        引き出しの中なので、なぜ止まったのかが画面上のどこにも無くなる
      -->
      <div
        v-if="feeds.finished"
        class="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
        data-testid="finished"
      >
        <p class="text-sm text-neutral-500" data-testid="finished-label">
          {{
            feeds.folder === null
              ? '全て読み終えた'
              : `「${folderLabel(feeds.folder)}」は全て読み終えた`
          }}
        </p>
        <p v-if="feeds.unreadOutsideScope > 0" class="text-xs text-neutral-500">
          他のフォルダに未読が {{ feeds.unreadOutsideScope }} 件ある
        </p>
        <!--
          **読み終えた画面にも入口を置く。** ここは次にすることが「増えるのを待つ」しか
          無い画面で、ヘッダの小さな印より、いま見ている場所に押すものがある方が早い。
          タブに戻ってきたときは自分で確かめるので（stores/session.ts）、これは
          戻らずにその場でもう一度確かめたいときのもの
        -->
        <button
          type="button"
          class="mt-2 rounded border border-neutral-300 px-3 py-1.5 text-xs text-neutral-600 hover:text-neutral-900 disabled:text-neutral-400 dark:border-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-100 dark:disabled:text-neutral-600"
          data-testid="finished-reload"
          :disabled="!canReload"
          @click="reload"
        >
          新着を確かめる
        </button>
      </div>
      <div
        v-else-if="!feeds.started"
        class="flex h-full items-center justify-center"
        data-testid="empty"
      >
        <p class="text-sm text-neutral-500">{{ emptyLabel }}</p>
      </div>
      <!--
        一覧モード（issue #52）。左右のスワイプは記事送りではなくフィード送り（s / a）にする
      -->
      <SkimList
        v-else-if="listMode"
        class="min-h-0 flex-1"
        :entries="feeds.currentEntries"
        :cursor="feeds.entryIndex"
        :expanded="expanded"
        :show-original="showOriginal"
        :is-pinned="pins.isMarked"
        :action-state="skimActionState"
        @select="selectSkimRow"
        @toggle="toggleExpanded()"
        @next-feed="feeds.nextFeed()"
        @prev-feed="feeds.prevFeed()"
        @read-all-and-next="handle(bindingOf('readAllAndNext'))"
        @link="reading.logLink($event)"
        @action="handle(bindingOf($event))"
      />
      <EntryReader
        v-else
        ref="reader"
        class="min-h-0 flex-1"
        :entry="readerEntry"
        :translated="showingTranslation"
        :empty-label="emptyLabel"
        :pinned="currentPinned"
        @next="feeds.nextEntry()"
        @prev="feeds.prevEntry()"
        @links="openOverlay('links')"
        @link="reading.logLink($event)"
      />
      <!--
        記事送りのバー。境界でラベルだけが変わる（docs/UX.md）。
        押す操作は j / k と同じ経路を通るので、キーとの食い違いが生まれない。

        **PC にも出す（issue #6）。** マウスだけで読み進める道が無かった。
        サイドバーの記事を選ぶ形にはしない（一覧は移動手段であって選択画面ではない、
        という docs/UX.md の方針に反する）

        **読み終えた画面にも出す（issue #28）。** スワイプを受ける EntryReader も
        ここには無いので、バーが無いとスマホでは戻る手段が無くなる
      -->
      <BottomBar
        v-if="feeds.finished || feeds.started"
        :at-first-entry="atFirstEntry"
        :at-last-entry="atLastEntry"
        :pinned="currentPinned"
        :open-url="shownEntryHref"
        :showing-entry="!feeds.finished"
        @prev="feeds.prevEntry()"
        @next="feeds.nextEntry()"
        @open="reading.logOpen()"
        @pin="togglePin()"
      />
    </main>

    <HelpOverlay v-if="activeOverlay === 'help'" @close="closeOverlay" />
    <SubscriptionManager
      v-if="activeOverlay === 'subscriptions'"
      :initial-url="pendingUrl"
      @close="closeOverlay"
    />
    <PinList
      v-if="activeOverlay === 'pins'"
      @close="closeOverlay"
      @open-all="openAllPins"
      @remove="(pin) => removePin(pin)"
      @bookmark="(pin) => bookmarkPin(pin)"
    />
    <LinkList
      v-if="activeOverlay === 'links'"
      ref="linkList"
      :rows="linkRows"
      :pinned-urls="pins.shownUrls"
      @close="closeOverlay"
      @open="(row) => openDetached(row.url)"
      @pin="toggleLinkPin"
    />
  </div>
</template>
