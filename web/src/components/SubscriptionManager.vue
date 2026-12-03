<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { AiPurpose, AiUsage, Feed, FeedCandidate, FeedErrorKind } from '@shared/types';
import { DIGEST_SUGGEST_THRESHOLD, MAIL_FEED_PREFIX, REPOSITORY_URL } from '@shared/types';
import { getAiUsage } from '@/lib/api';
import { bookmarkTemplate, DEFAULT_BOOKMARK_TEMPLATE, saveBookmarkTemplate } from '@/lib/bookmark';
import { bookmarkletFor } from '@/lib/bookmarklet';
import { confirmUnsubscribe, isStalled, UNCATEGORIZED } from '@/lib/subscriptions';
import { sortByReadingOrder, useFeedsStore } from '@/stores/feeds';
import { useNsfwStore } from '@/stores/nsfw';
import { useSessionStore } from '@/stores/session';

/**
 * 購読管理。**ここだけは普通のフォーム UI でよい**（docs/ROADMAP.md M5）。
 *
 * 読む操作と違って頻度が低く、サーバの応答（フィードの検出結果、初回クロールで
 * 取れた記事）をその場で見せる必要がある。待たせないための作り込みはしない。
 */
const feeds = useFeedsStore();
const session = useSessionStore();

const emit = defineEmits<{ close: [] }>();

/** レートは 1–5（docs/UX.md）。高い方が先に読まれるので降順で並べる */
const RATE_OPTIONS = [5, 4, 3, 2, 1];

/**
 * 一括解除の対象にする失敗と、消してよいと判断するまでの連続失敗回数。
 *
 * 何度試しても結果が変わらないもの（404 は何度引いても 404）は 1 回で足りる。
 * 接続できない・応答が無いは、相手の一時的な不調やこちらの回線でも起きるので、
 * 2 回続けて失敗するまで待つ。**解除は取り消せず記事ごと消える**ので、
 * 迷う側は残す方に倒す。
 *
 * 接続断（connection_lost）と 5xx は、続いていても相手の障害であることが多いので
 * 対象にしない。
 */
const REMOVABLE: Record<string, { label: string; minFailures: number }> = {
  not_found: { label: '見つからない（404 / 410）', minFailures: 1 },
  forbidden: { label: '拒否される（401 / 403）', minFailures: 1 },
  not_a_feed: { label: 'フィードではない', minFailures: 1 },
  unreachable: { label: '接続できない（ドメイン消滅）', minFailures: 2 },
  timeout: { label: '応答が無い（打ち切り）', minFailures: 2 },
};

function isRemovable(feed: Feed): boolean {
  if (feed.lastErrorKind === null) return false;
  const rule = REMOVABLE[feed.lastErrorKind];
  return rule !== undefined && feed.consecutiveFailures >= rule.minFailures;
}

/** 失敗の分類を日本語にする。分類が無い（成功している）場合は空 */
function reasonLabel(kind: FeedErrorKind | null): string {
  if (kind === null) return '';
  return REMOVABLE[kind]?.label ?? kind;
}

/**
 * ブックマークレットから渡された購読先（issue #4）。開いた時点でそのまま登録する。
 *
 * 確認を挟まないのは、押した本人が「このサイトを購読する」と決めて押しているため。
 * 取り違えたら一覧からその場で解除できる。フィードが複数見つかったときだけ、
 * いつもどおり候補を出して選んでもらう
 */
const props = defineProps<{ initialUrl?: string | null }>();

/** ブックマークバーに入れる 1 行。リーダー自身の出どころから組み立てる */
const bookmarklet = computed(() => bookmarkletFor(window.location.origin));

const url = ref('');
const rate = ref(3);
const folder = ref('');
const busy = ref(false);
const message = ref<string | null>(null);
const error = ref<string | null>(null);
/** フィードが複数見つかったときの選択肢。選ぶまで登録しない */
const candidates = ref<FeedCandidate[]>([]);
/**
 * 手で書いた取得定義（issue #40）。RSS を出さないサイトのうち、ページから推定できない
 * もの（裏の API を叩く SPA）は、開発時に調べて書いた定義をここに貼って購読する
 */
const recipeText = ref('');
const recipeOpen = ref(false);

// 並びは左ペインと同じ読む順序にする。ここだけ別の規則で並べると、
// 「上にあるものから読まれる」という前提が画面ごとに食い違う。
//
// **隠しているフィード（issue #23）はここにも出さない。** 件数にも一括解除の対象にも
// 入れない。印を外すのは、表示を有効にした端末でやる
const sorted = computed(() => sortByReadingOrder(feeds.shownFeeds));

/** この端末で NSFW を出すか。切り替えはこの画面だけに置く（stores/nsfw.ts） */
const nsfw = useNsfwStore();

/**
 * 入力欄に出すフォルダ名の候補（issue #3）。左ペインの絞り込みと同じ一覧を引く。
 *
 * **選択肢ではなく候補に留める。** 新しいフォルダはその場で作れなければならないので、
 * 自由入力は残す。datalist なら、打ち始めれば絞り込まれ、空欄で開けば一覧が出る。
 * 手で全部打つのに比べて、表記ゆれ（「開発・WEB」と「開発・web」）が生まれにくい。
 *
 * 未分類（空文字）は落とす。空の候補を出しても選びようがない
 */
const folders = computed(() => feeds.folders.filter((name) => name !== ''));

/** 取りに行っても直らない失敗をしているフィード。一括解除の対象そのもの */
const removable = computed(() => sorted.value.filter(isRemovable));

/**
 * 一覧を「問題のあるフィードだけ」に絞る。消す前に中身を見せるための表示。
 * 対象が無くなったら自動で戻す（絞り込みを解除する導線ごと消えて詰むため）。
 */
const problemsOnly = ref(false);

/**
 * 名前・URL・フォルダでの絞り込み。
 *
 * 購読が増えると、レート変更や解除といった「特定の 1 件」への操作より、
 * その 1 件に辿り着く手間の方が大きくなる。突き合わせ先に URL を入れているのは、
 * 同じ名前のブログを URL で見分けたいことがあるため。
 */
const search = ref('');

function matches(feed: Feed, needle: string): boolean {
  return `${feed.title}\n${feed.url}\n${feed.folder}`.toLowerCase().includes(needle);
}

/** 「問題のあるフィードだけ」と文字列の絞り込みは重ねて効く */
const rows = computed(() => {
  const base = problemsOnly.value && removable.value.length > 0 ? removable.value : sorted.value;
  const needle = search.value.trim().toLowerCase();
  return needle === '' ? base : base.filter((feed) => matches(feed, needle));
});

async function removeUnreachable(): Promise<void> {
  const targets = removable.value;
  const summary = Object.entries(
    targets.reduce<Record<string, number>>((count, feed) => {
      const label = reasonLabel(feed.lastErrorKind);
      count[label] = (count[label] ?? 0) + 1;
      return count;
    }, {}),
  )
    .map(([label, count]) => `  ${label}: ${count} 件`)
    .join('\n');

  // 記事ごと消える。取り消せないので、理由の内訳を見せてから確認する
  if (!window.confirm(`${targets.length} 件の購読を解除する。記事も消える\n\n${summary}`)) return;

  await run(async () => {
    const removed = await session.unsubscribeMany(targets.map((feed) => feed.id));
    message.value =
      removed.length === targets.length
        ? `${removed.length} 件の購読を解除した`
        : `${removed.length} 件を解除した（${targets.length - removed.length} 件は失敗）`;
    if (removable.value.length === 0) problemsOnly.value = false;
  });
}

onMounted(() => {
  const initial = props.initialUrl;
  if (initial === undefined || initial === null) return;
  url.value = initial;

  // **起動が落ち着くまで待つ。** 途中で足すと、後から届く bootstrap の一覧
  // （足す前のもの）で上書きされ、サーバには居るのに画面から消える。
  // 購読は待ってよい操作なので、ここは素直に待つ（読む操作は待たせない）
  let done = false;
  let stop: (() => void) | null = null;
  stop = watch(
    () => session.phase === 'ready' || session.error !== null,
    (settled) => {
      if (!settled || done) return;
      done = true;
      stop?.();
      void add(initial);
    },
    { immediate: true },
  );
});

function report(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err);
}

async function run(action: () => Promise<void>): Promise<void> {
  busy.value = true;
  error.value = null;
  message.value = null;
  try {
    await action();
  } catch (err) {
    report(err);
  } finally {
    busy.value = false;
  }
}

function add(feedUrl: string, chosen?: FeedCandidate): Promise<void> {
  return run(async () => {
    // **候補を選んだときは貼った定義を使わない。** 貼ったまま検出に回った URL の候補
    // （ふつうの RSS）を選ぶと、その RSS が定義で読むフィードとして登録されてしまう
    const recipe = chosen === undefined ? manualRecipe() : chosen.recipe;
    const result = await session.subscribe({
      url: feedUrl,
      rate: rate.value,
      folder: folder.value.trim(),
      ...(recipe === undefined ? {} : { recipe, recipeSource: chosen?.recipeSource ?? 'manual' }),
    });
    if (result.kind === 'candidates') {
      candidates.value = result.candidates;
      if (result.candidates.some((candidate) => candidate.recipe !== undefined)) {
        // フィードが無く、ページから記事の一覧を推定した。外れることがあるので、
        // 何が取れたかを見せて選ばせる
        message.value =
          'フィードが無かったので、ページから記事の一覧を推定した。見出しを確かめて購読する';
        return;
      }
      // **どこで見つけたかを言う。** 貼った URL にフィードが無いときは上の階層まで
      // 遡るので（note の記事ページなど）、黙って 1 件だけ並べると
      // 「頼んでいないものを勧められている」ようにしか見えない
      message.value =
        result.foundAt === feedUrl
          ? 'フィードが複数見つかった。どれを購読するか選ぶ'
          : `貼った URL にフィードが無かった。${result.foundAt} で見つけたものから選ぶ`;
      return;
    }
    candidates.value = [];
    url.value = '';
    recipeText.value = '';
    message.value = '購読を追加した';
  });
}

/** 貼られた取得定義。空なら undefined。JSON として読めなければその場で止める */
function manualRecipe(): unknown {
  const text = recipeText.value.trim();
  if (!recipeOpen.value || text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('取得定義が JSON として読めない');
  }
}

function remove(feed: Feed): Promise<void> | undefined {
  if (!confirmUnsubscribe(feed)) return;
  return run(async () => {
    await session.unsubscribe(feed.id);
    message.value = '購読を解除した';
  });
}

function changeRate(feed: Feed, value: string): Promise<void> {
  return run(() => session.editFeed(feed.id, { rate: Number(value) }));
}

function changeFolder(feed: Feed, value: string): Promise<void> {
  return run(() => session.editFeed(feed.id, { folder: value.trim() }));
}

/**
 * 改名。失敗したら入力欄を元の値に戻す。
 * feed.title が変わっていない以上 Vue は再描画しないので、
 * 放っておくと保存できなかった文字列が残り続けて保存済みに見える。
 */
async function rename(feed: Feed, input: HTMLInputElement): Promise<void> {
  const title = input.value.trim();
  if (title === '' || title === feed.title) {
    input.value = feed.title;
    return;
  }
  await run(() => session.editFeed(feed.id, { title }));
  if (error.value !== null) input.value = feed.title;
}

/**
 * 入切の状態そのものを見せるトグル（全文 / NSFW）の見た目。枠は切のときも
 * transparent で残す。消すと幅が動いて、行ごとに後ろのボタンの位置がずれる
 */
function toggleClass(on: boolean): string {
  const state = on
    ? 'border-neutral-400 text-neutral-900 dark:border-neutral-500 dark:text-neutral-100'
    : 'border-transparent text-neutral-400 dark:text-neutral-600';
  return `rounded border px-1.5 ${state}`;
}

function toggleDisabled(feed: Feed): Promise<void> {
  return run(() => session.editFeed(feed.id, { disabled: !feed.disabled }));
}

/**
 * 全文取得の入切（M7）。入れた直後はそのまま取りに行く。
 *
 * 設定だけ変えて次の定期取得を待たせると、手持ちの未読が要約のまま残って
 * 「入れたのに何も変わらない」ように見える。取得の中で未取得の未読が埋まる
 * （src/crawler/fulltext.ts）ので、手動更新と同じ経路に乗せれば足りる。
 */
async function toggleFullText(feed: Feed): Promise<void> {
  const fullText = !feed.fullText;
  await run(async () => {
    await session.editFeed(feed.id, { fullText });
    if (!fullText) {
      // サーバ側は取ってあった本文を捨てている。手元にも差し替わったものが
      // 残っているので、取り直して要約に戻す（抽出を仕損じたときの戻し道）
      await session.reloadFeedEntries(feed.id);
      message.value = '全文取得を止めて、本文をフィードの配信内容に戻した';
      return;
    }
    await session.refresh(feed.id);
    message.value = '全文取得を入れて、未読の本文を取りに行った';
  });
}

/**
 * 翻訳の入切（issue #42）。全文取得と同じく、入れた直後に手動更新の経路で訳させる。
 * 切ったときはサーバが訳文を捨てているので、手元も取り直して原文に戻す
 */
async function toggleTranslate(feed: Feed): Promise<void> {
  const translate = !feed.translate;
  await run(async () => {
    await session.editFeed(feed.id, { translate });
    if (!translate) {
      await session.reloadFeedEntries(feed.id);
      message.value = '翻訳を止めて、原文に戻した';
      return;
    }
    await session.refresh(feed.id);
    message.value = '翻訳を入れて、未読を訳した（多いときは次の取得で続きを訳す）';
  });
}

/**
 * 一覧モードの入切（issue #52）。表示だけの設定なので、記事を取り直したりはしない。
 * 読んでいる最中のフィードなら、その場で表示が切り替わる
 */
async function toggleView(feed: Feed): Promise<void> {
  const view = feed.view === 'list' ? 'entries' : 'list';
  await run(async () => {
    await session.editFeed(feed.id, { view });
    message.value = view === 'list' ? '開いたら未読を一覧で並べる' : '開いたら 1 件ずつ本文を出す';
  });
}

/**
 * 要約カードの入切（issue #51）。翻訳と同じく、入れた直後に手動更新の経路で作らせる。
 * 切ったときはサーバがカードを捨てているので、手元も取り直して消す
 */
async function toggleDigest(feed: Feed): Promise<void> {
  const digest = !feed.digest;
  await run(async () => {
    await session.editFeed(feed.id, { digest });
    if (!digest) {
      await session.reloadFeedEntries(feed.id);
      message.value = '要約カードを止めて、作ったカードを消した';
      return;
    }
    await session.refresh(feed.id);
    // 作れたかどうかはここでは分からない（AI が使えない回は作らずに次の回へ回す）ので、
    // 作ったとは言い切らない
    message.value = '要約カードを入れた。未読に作れた分から出る（残りは次の取得で作る）';
  });
}

/**
 * Workers AI の使用量（issue #51）。開いたときに 1 度だけ取る（購読管理を開くたびに
 * 取りに行かない）。サーバが日と用途ごとに足して返す
 */
const usage = ref<AiUsage[] | null>(null);
const usageError = ref<string | null>(null);

async function loadUsage(open: boolean): Promise<void> {
  if (!open || usage.value !== null) return;
  usageError.value = null;
  try {
    usage.value = (await getAiUsage()).usage;
  } catch (err) {
    usageError.value = err instanceof Error ? err.message : String(err);
  }
}

const PURPOSE_LABELS: Record<AiPurpose, string> = {
  translate: '翻訳',
  digest: '要約カード',
  podcast: 'Podcast',
  other: 'その他',
};

/** 無料枠は UTC の 0 時で戻るので、日付も UTC で出す */
function usageDay(day: number): string {
  return new Date(day * 1000).toISOString().slice(0, 10);
}

/**
 * 文字起こしの入切（issue #46）。**入れても手動更新で起こさない。** 1 本に数回の cron を
 * 要し、手動更新の応答を何分も待たせることになるので、次の cron からの取り掛かりに任せる。
 * 切っても、済んだ要約は残る（作り直すと無料枠を音声の長さだけ使い直すため）
 */
function toggleTranscribe(feed: Feed): Promise<void> {
  const transcribe = !feed.transcribe;
  return run(async () => {
    await session.editFeed(feed.id, { transcribe });
    message.value = transcribe
      ? '文字起こしを入れた。最新 3 回分を、次の定期取得から順に起こす（1 回分に 20 分ほど）'
      : '文字起こしを止めた。済んだ要約は残る';
  });
}

/**
 * NSFW の印の付け外し（issue #23）。
 *
 * **隠している端末で付けると、その行はこの場で消える。** 何も言わないと消えた理由が
 * 分からないので、隠したことを知らせる。外すには表示を有効にする必要がある
 */
function toggleNsfw(feed: Feed): Promise<void> {
  const marked = !feed.nsfw;
  return run(async () => {
    await session.editFeed(feed.id, { nsfw: marked });
    if (marked && !nsfw.visible) {
      message.value = 'NSFW にした。この端末では隠しているので、一覧からも外した';
    }
  });
}

/** 設定欄に出す送り先。既定のままなら空（placeholder が既定を見せる） */
function savedBookmarkTarget(): string {
  const template = bookmarkTemplate();
  return template === DEFAULT_BOOKMARK_TEMPLATE ? '' : template;
}

const bookmarkTarget = ref(savedBookmarkTarget());

/**
 * 外部ブックマークの送り先を変える（issue #22）。使えないひな形は覚えず、
 * 入力欄を元に戻す。残すと、保存できなかった文字列が保存済みに見える（改名と同じ）
 */
function changeBookmarkTarget(input: HTMLInputElement): void {
  error.value = null;
  message.value = null;
  const result = saveBookmarkTemplate(input.value);
  if (result === 'saved') {
    message.value = 'ブックマーク先を変えた';
  } else if (result === 'invalid') {
    error.value = 'ブックマーク先は {url} を含む http / https の URL で指定する';
  } else {
    error.value = 'ブックマーク先を覚えられなかった（この端末は設定を保存できない）';
  }
  bookmarkTarget.value = savedBookmarkTarget();
  input.value = bookmarkTarget.value;
}

function refresh(feed: Feed): Promise<void> {
  return run(async () => {
    const added = await session.refresh(feed.id);
    message.value = added === 0 ? '新着は無かった' : `${added} 件の新着を取得した`;
  });
}

async function onOpmlSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file === undefined) return;

  await run(async () => {
    const result = await session.restoreFromOpml(file);
    const failed =
      result.failed.length === 0 ? '' : `、${result.failed.length} 件は取り込めなかった`;
    message.value = `${result.imported} 件を取り込んだ（${result.skipped} 件は購読済み）${failed}`;
  });
  // 同じファイルをもう一度選べるようにする
  input.value = '';
}
</script>

<template>
  <!--
    **パネルは画面に収める（issue #8）。** 伸びるのは購読の一覧だけなので、そこだけを
    スクロールさせ、追加フォームと下段の導線は常に見える位置に留める。全体を流すと、
    購読が増えるほど「追加」も「OPML」も画面外へ出ていく

    **パネル自体にも overflow-y-auto を残す。** 一覧は 0 まで縮むが、追加フォームと
    下段の導線はそれ以上縮まない（flex 子の min-height は auto）。横向きのスマホのように
    縦が 330px を切ると合計が入り切らず、逃げ場が無いと下段の導線がパネルの外へ落ちる
  -->
  <div
    class="fixed inset-0 z-10 flex items-start justify-center bg-black/50 p-4 md:p-8"
    data-testid="subscription-manager"
    @click.self="emit('close')"
  >
    <div
      class="subtle-scrollbar flex max-h-full w-full max-w-3xl flex-col overflow-y-auto rounded bg-white p-5 text-sm shadow-lg dark:bg-neutral-900"
    >
      <div class="flex items-center justify-between">
        <h2 class="text-base font-bold">購読管理</h2>
        <button class="text-xs text-neutral-500 hover:underline" @click="emit('close')">
          閉じる（Esc）
        </button>
      </div>

      <form class="mt-4 flex flex-wrap items-end gap-2" @submit.prevent="add(url)">
        <label class="flex flex-1 flex-col gap-1">
          <span class="text-xs text-neutral-500">サイト URL / フィード URL</span>
          <input
            v-model="url"
            type="text"
            required
            placeholder="https://example.com/"
            data-testid="feed-url"
            class="rounded border border-neutral-300 px-2 py-1 dark:border-neutral-700 dark:bg-neutral-800"
          />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-xs text-neutral-500">レート</span>
          <select
            v-model.number="rate"
            class="rounded border border-neutral-300 px-2 py-1 dark:border-neutral-700 dark:bg-neutral-800"
          >
            <option v-for="value in [5, 4, 3, 2, 1]" :key="value" :value="value">
              {{ value }}
            </option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-xs text-neutral-500">フォルダ</span>
          <input
            v-model="folder"
            type="text"
            list="folder-options"
            :placeholder="`空欄なら${UNCATEGORIZED}`"
            class="w-32 rounded border border-neutral-300 px-2 py-1 dark:border-neutral-700 dark:bg-neutral-800"
          />
        </label>
        <button
          type="submit"
          :disabled="busy"
          data-testid="feed-add"
          class="rounded bg-neutral-800 px-3 py-1 text-white disabled:opacity-50 dark:bg-neutral-200 dark:text-neutral-900"
        >
          追加
        </button>
      </form>

      <p v-if="message" class="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
        {{ message }}
      </p>
      <p v-if="error" class="mt-2 text-xs text-red-700 dark:text-red-400" data-testid="feed-error">
        {{ error }}
      </p>

      <ul v-if="candidates.length > 0" class="mt-2 space-y-1" data-testid="feed-candidates">
        <li v-for="candidate in candidates" :key="candidate.url">
          <button class="text-left text-xs hover:underline" @click="add(candidate.url, candidate)">
            {{ candidate.title ?? candidate.url }}
            <span class="text-neutral-500">{{ candidate.url }}</span>
            <span v-if="candidate.recipe !== undefined" class="text-neutral-500">
              （ページから推定した記事の一覧）
            </span>
          </button>
          <ul
            v-if="candidate.preview"
            class="ml-4 list-disc text-xs text-neutral-500"
            data-testid="feed-candidate-preview"
          >
            <li v-for="title in candidate.preview" :key="title">{{ title }}</li>
          </ul>
        </li>
      </ul>

      <details
        class="mt-2 text-xs"
        :open="recipeOpen"
        @toggle="recipeOpen = ($event.target as HTMLDetailsElement).open"
      >
        <summary class="cursor-pointer text-neutral-500">取得定義を貼って追加する</summary>
        <p class="mt-1 text-neutral-500">
          RSS を出さず、ページから推定もできないサイト向け。上の URL 欄に購読の URL を入れ、
          開発時に調べて書いた取得定義（JSON）をここに貼って「追加」する
        </p>
        <textarea
          v-model="recipeText"
          rows="6"
          class="mt-1 w-full rounded border border-neutral-300 px-2 py-1 font-mono dark:border-neutral-700 dark:bg-neutral-800"
          data-testid="feed-recipe"
        ></textarea>
      </details>

      <div class="mt-5 flex items-center gap-3 text-xs">
        <input
          v-model="search"
          type="search"
          class="w-full max-w-xs rounded border border-neutral-300 px-2 py-1 dark:border-neutral-700"
          placeholder="名前 / URL / フォルダで絞り込む"
          data-testid="feed-search"
        />
        <template v-if="search.trim() !== ''">
          <span class="text-neutral-500" data-testid="search-count">
            {{ rows.length }} / {{ sorted.length }} 件
          </span>
          <button class="hover:underline" data-testid="clear-search" @click="search = ''">
            絞り込みを消す
          </button>
        </template>
      </div>

      <!--
        列幅は固定してあるので、狭い画面では表だけを横に流す（本文の表と同じ考え方。
        docs/UX.md）。入る幅が無いまま table-fixed で詰めると、タイトルが 1 文字ずつ
        縦に折り返されて読めなくなる
      -->
      <div class="subtle-scrollbar mt-2 min-h-0 flex-1 overflow-auto">
        <table class="w-full min-w-[36rem] table-fixed border-collapse text-xs">
          <!-- 一覧だけが流れるので、列の見出しは上端に貼り付けて残す -->
          <thead class="sticky top-0 bg-white text-left text-neutral-500 dark:bg-neutral-900">
            <tr>
              <th class="w-auto py-1">タイトル</th>
              <th class="w-16 py-1">レート</th>
              <th class="w-28 py-1">フォルダ</th>
              <th class="w-16 py-1 text-right">未読</th>
              <th class="w-52 py-1"></th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="feed in rows"
              :key="feed.id"
              class="border-t border-neutral-200 align-top dark:border-neutral-800"
              :data-testid="`manage-feed-${feed.id}`"
            >
              <td class="py-1 pr-2">
                <input
                  :value="feed.title"
                  class="w-full bg-transparent"
                  :class="feed.disabled ? 'text-neutral-400 line-through' : ''"
                  @change="rename(feed, $event.target as HTMLInputElement)"
                />
                <a
                  :href="feed.siteUrl ?? feed.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="block truncate text-neutral-500 hover:underline"
                >
                  {{ feed.url }}
                </a>
                <p
                  v-if="feed.fullTextSuggested && !feed.fullText"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-full-text-hint-${feed.id}`"
                >
                  要約しか配信していない。「全文」で記事ページから本文を取ってこられる
                </p>
                <p
                  v-if="feed.url.startsWith(MAIL_FEED_PREFIX)"
                  class="text-neutral-500"
                  :data-testid="`manage-mail-${feed.id}`"
                >
                  メールマガジン。要らなければ「停止」にする（解除すると、次のメールで作り直される）
                </p>
                <p
                  v-if="feed.recipeSource !== null"
                  class="text-neutral-500"
                  :data-testid="`manage-recipe-${feed.id}`"
                >
                  {{
                    feed.recipeSource === 'manual'
                      ? '貼った取得定義で読んでいる'
                      : 'RSS が無いので、ページから推定した取得定義で読んでいる'
                  }}
                </p>
                <p
                  v-if="feed.skimmed"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-skimmed-${feed.id}`"
                >
                  最近ほとんど読まずに送っている。レートを下げるか、要らなければ解除する
                </p>
                <p
                  v-if="feed.translateSuggested && !feed.translate"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-translate-hint-${feed.id}`"
                >
                  日本語以外の記事が並んでいる。「翻訳」で日本語に訳して読める
                </p>
                <!--
                  要約カードと一覧モード（issue #52）は同じ条件でまとめて勧める。どちらかを
                  決めたらサーバが勧めをやめる（digestSuggested が立たなくなる）
                -->
                <p
                  v-if="feed.digestSuggested && !feed.digest"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-digest-hint-${feed.id}`"
                >
                  新着が多い（直近 1 日で {{ DIGEST_SUGGEST_THRESHOLD }}
                  件以上）。「要約」で記事に要約カードを添え、「一覧」で読む前に選り分けられる
                </p>
                <!--
                  要約しか配信していないフィードは、description の 1〜3 文を要約し直すことになる。
                  勧めの一行（manage-full-text-hint）と同じ条件で、要約カードを入れているときだけ出す
                -->
                <p
                  v-if="feed.digest && feed.fullTextSuggested && !feed.fullText"
                  class="text-neutral-500"
                  :data-testid="`manage-digest-full-text-${feed.id}`"
                >
                  本文が要約しか無い。「全文」も入れると要約カードの精度が上がる
                </p>
                <p
                  v-if="feed.transcribeSuggested && !feed.transcribe"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-transcribe-hint-${feed.id}`"
                >
                  Podcast のようだ。「文字起こし」で最新 3 回分を文字起こしして要約できる
                </p>
                <p
                  v-if="feed.fullText && feed.fullTextBlocked"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-full-text-blocked-${feed.id}`"
                >
                  記事ページの取得がサイトの robots.txt で禁じられているので、全文を取っていない
                </p>
                <p
                  v-if="isStalled(feed)"
                  class="text-amber-700 dark:text-amber-500"
                  :data-testid="`manage-stalled-${feed.id}`"
                >
                  失敗が続いたので取得を止めた。直したら「再開」、要らなければ「解除」
                </p>
                <p v-if="feed.lastError" class="text-red-700 dark:text-red-400">
                  {{ feed.lastError }}
                  <span v-if="feed.consecutiveFailures > 1">
                    — {{ feed.consecutiveFailures }} 回連続
                  </span>
                  <span v-if="isRemovable(feed)">（{{ reasonLabel(feed.lastErrorKind) }}）</span>
                </p>
              </td>
              <td class="py-1 pr-2">
                <select
                  :value="feed.rate"
                  class="bg-transparent"
                  @change="changeRate(feed, ($event.target as HTMLSelectElement).value)"
                >
                  <option v-for="value in RATE_OPTIONS" :key="value" :value="value">
                    {{ value }}
                  </option>
                </select>
              </td>
              <td class="py-1 pr-2">
                <input
                  :value="feed.folder"
                  list="folder-options"
                  class="w-full bg-transparent"
                  :data-testid="`feed-folder-${feed.id}`"
                  @change="changeFolder(feed, ($event.target as HTMLInputElement).value)"
                />
              </td>
              <td class="py-1 pr-2 text-right tabular-nums">{{ feed.unreadCount }}</td>
              <td class="space-x-2 py-1 text-right">
                <!--
                全文取得は入切の状態そのものを見せたいので、他と違って枠付きの
                トグルにする。文言は入切で変えない。変えると幅が動いて、行ごとに
                後ろのボタンの位置がずれる。枠は切のときも transparent で残す
              -->
                <button
                  :class="toggleClass(feed.fullText)"
                  :disabled="busy"
                  :aria-pressed="feed.fullText"
                  :title="
                    feed.fullText
                      ? '記事ページから本文を取ってくる（入）'
                      : '要約しか配信しないフィードで、記事ページから本文を取ってくる（切）'
                  "
                  :data-testid="`manage-full-text-${feed.id}`"
                  @click="toggleFullText(feed)"
                >
                  全文
                </button>
                <!-- 全文と同じ形のトグル。入切の状態そのものを見せる -->
                <button
                  :class="toggleClass(feed.translate)"
                  :disabled="busy"
                  :aria-pressed="feed.translate"
                  :title="
                    feed.translate
                      ? '日本語以外の記事を訳す（入）。t で原文と切り替える'
                      : '日本語以外の記事を日本語に訳す（切）'
                  "
                  :data-testid="`manage-translate-${feed.id}`"
                  @click="toggleTranslate(feed)"
                >
                  翻訳
                </button>
                <button
                  :class="toggleClass(feed.digest)"
                  :disabled="busy"
                  :aria-pressed="feed.digest"
                  :title="
                    feed.digest
                      ? '記事に要約カードを添える（入）。Workers AI を記事の数だけ使う'
                      : '記事に要約カードを添える（切）。Workers AI を記事の数だけ使う'
                  "
                  :data-testid="`manage-digest-${feed.id}`"
                  @click="toggleDigest(feed)"
                >
                  要約
                </button>
                <button
                  :class="toggleClass(feed.view === 'list')"
                  :disabled="busy"
                  :aria-pressed="feed.view === 'list'"
                  :title="`開いたら未読を 1 行ずつ並べる（${feed.view === 'list' ? '入' : '切'}）。c で一時的に切り替えられる`"
                  :data-testid="`manage-view-${feed.id}`"
                  @click="toggleView(feed)"
                >
                  一覧
                </button>
                <button
                  v-if="feed.podcast"
                  :class="toggleClass(feed.transcribe)"
                  :disabled="busy"
                  :aria-pressed="feed.transcribe"
                  :title="
                    feed.transcribe
                      ? 'Podcast の最新 3 回分を文字起こしして要約する（入）'
                      : 'Podcast の最新 3 回分を文字起こしして要約する（切）'
                  "
                  :data-testid="`manage-transcribe-${feed.id}`"
                  @click="toggleTranscribe(feed)"
                >
                  文字起こし
                </button>
                <button
                  :class="toggleClass(feed.nsfw)"
                  :disabled="busy"
                  :aria-pressed="feed.nsfw"
                  :title="
                    feed.nsfw
                      ? '表示を有効にした端末でしか出さない（入）'
                      : '表示を有効にした端末でしか出さないようにする（切）'
                  "
                  :data-testid="`manage-nsfw-${feed.id}`"
                  @click="toggleNsfw(feed)"
                >
                  NSFW
                </button>
                <button class="hover:underline" :disabled="busy" @click="refresh(feed)">
                  更新
                </button>
                <button class="hover:underline" :disabled="busy" @click="toggleDisabled(feed)">
                  {{ feed.disabled ? '再開' : '停止' }}
                </button>
                <button
                  class="text-red-700 hover:underline dark:text-red-400"
                  :disabled="busy"
                  :data-testid="`manage-delete-${feed.id}`"
                  @click="remove(feed)"
                >
                  解除
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p
        v-if="rows.length === 0 && search.trim() !== ''"
        class="py-3 text-xs text-neutral-500"
        data-testid="no-matching-feeds"
      >
        絞り込みに一致する購読が無い
      </p>

      <div
        v-if="removable.length > 0"
        class="mt-3 flex flex-wrap items-center gap-3 rounded bg-amber-50 px-3 py-2 text-xs dark:bg-amber-950"
        data-testid="unreachable-bar"
      >
        <span>取得できないフィードが {{ removable.length }} 件ある</span>
        <button
          class="hover:underline"
          data-testid="toggle-problems"
          @click="problemsOnly = !problemsOnly"
        >
          {{ problemsOnly ? '全て表示' : '問題のあるフィードだけ表示' }}
        </button>
        <button
          class="text-red-700 hover:underline dark:text-red-400"
          :disabled="busy"
          data-testid="remove-unreachable"
          @click="removeUnreachable"
        >
          {{ removable.length }} 件をまとめて解除
        </button>
      </div>

      <!--
        Workers AI の使用量（issue #51）。翻訳・要約カード・Podcast が同じ無料枠を取り合うので、
        どれがどれだけ使ったかを見る。neurons は応答から取れないので数えていない
      -->
      <details
        class="mt-3 text-xs"
        data-testid="ai-usage"
        @toggle="loadUsage(($event.target as HTMLDetailsElement).open)"
      >
        <summary class="cursor-pointer text-neutral-500">Workers AI の使用量（直近 7 日）</summary>
        <p v-if="usageError" class="mt-1 text-red-700 dark:text-red-400">{{ usageError }}</p>
        <p v-else-if="usage === null" class="mt-1 text-neutral-500">読み込み中</p>
        <p v-else-if="usage.length === 0" class="mt-1 text-neutral-500">使っていない</p>
        <table v-else class="mt-1 w-full border-collapse tabular-nums">
          <thead class="text-left text-neutral-500">
            <tr>
              <th class="py-0.5">日付（UTC）</th>
              <th class="py-0.5">用途</th>
              <th class="py-0.5 text-right">回数</th>
              <th class="py-0.5 text-right">失敗</th>
              <th class="py-0.5 text-right">入力トークン</th>
              <th class="py-0.5 text-right">出力トークン</th>
              <th class="py-0.5 text-right">音声（分）</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in usage"
              :key="`${row.day}/${row.purpose}`"
              :data-testid="`ai-usage-${usageDay(row.day)}-${row.purpose}`"
            >
              <td class="py-0.5">{{ usageDay(row.day) }}</td>
              <td class="py-0.5">{{ PURPOSE_LABELS[row.purpose] }}</td>
              <td class="py-0.5 text-right">{{ row.calls.toLocaleString('ja-JP') }}</td>
              <td class="py-0.5 text-right">{{ row.failures.toLocaleString('ja-JP') }}</td>
              <td class="py-0.5 text-right">{{ row.inputTokens.toLocaleString('ja-JP') }}</td>
              <td class="py-0.5 text-right">{{ row.outputTokens.toLocaleString('ja-JP') }}</td>
              <td class="py-0.5 text-right">{{ Math.round(row.audioSeconds / 60) }}</td>
            </tr>
          </tbody>
        </table>
      </details>

      <!--
        下段の導線。**1 行にまとめる（issue #8）。** 説明文は title に寄せて、
        一覧に使える高さを削らない。ブックマークレット（issue #4）はブックマーク
        バーへドラッグして使い、押すとこの画面が開いて登録まで済む
      -->
      <div
        class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-neutral-200 pt-3 text-xs dark:border-neutral-800"
      >
        <a href="/api/opml" download class="hover:underline">OPML を書き出す</a>
        <label class="hover:underline" title="取り込んだ購読は次回の定期取得で記事が入る">
          OPML を取り込む
          <input
            type="file"
            accept=".opml,.xml,text/x-opml"
            class="hidden"
            @change="onOpmlSelected"
          />
        </label>
        <a
          :href="bookmarklet"
          class="rounded border border-neutral-400 px-2 py-1 dark:border-neutral-600"
          data-testid="bookmarklet"
          title="ブックマークバーにドラッグしておくと、見ているサイトのフィードをその場で購読できる"
          @click.prevent
        >
          Ratatoskr に追加
        </a>
        <!--
          端末ごとの設定（issue #23）。**覚えるのはこの端末だけ**で、他の端末には
          伝わらない。切ると、印の付いたフィードとそのピンがこの端末から見えなくなる
        -->
        <label
          class="flex items-center gap-1"
          title="NSFW の印を付けたフィードと、そのピンをこの端末で出す。他の端末には伝わらない"
        >
          <input
            type="checkbox"
            :checked="nsfw.visible"
            data-testid="nsfw-visible"
            @change="nsfw.setVisible(($event.target as HTMLInputElement).checked)"
          />
          この端末で NSFW を表示
        </label>
        <!--
          外部ブックマークの送り先（issue #22）。これも端末ごとの設定。既定の
          ままなら空欄にして、ひな形は placeholder で見せる（変えていないことが分かる）
        -->
        <label
          class="flex items-center gap-1"
          title="b とピン一覧の「ブクマ」が開く URL。{url} と {title} が記事のものに差し替わる。空欄なら、はてなブックマーク"
        >
          ブックマーク先
          <input
            type="url"
            :value="bookmarkTarget"
            :placeholder="DEFAULT_BOOKMARK_TEMPLATE"
            class="w-56 rounded border border-neutral-300 px-2 py-0.5 dark:border-neutral-700 dark:bg-neutral-800"
            data-testid="bookmark-template"
            @change="changeBookmarkTarget($event.target as HTMLInputElement)"
          />
        </label>
        <a
          :href="REPOSITORY_URL"
          target="_blank"
          rel="noopener noreferrer"
          class="ml-auto text-neutral-500 hover:underline"
          data-testid="manager-repository-link"
        >
          GitHub
        </a>
      </div>
    </div>

    <!--
      フォルダ名の候補（issue #3）。追加フォームと一覧の各行で同じものを引く。
      datalist は 1 つを共有できるので、行の数だけ複製しない
    -->
    <datalist id="folder-options">
      <option v-for="name in folders" :key="name" :value="name" />
    </datalist>
  </div>
</template>
