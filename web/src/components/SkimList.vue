<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { Entry } from '@shared/types';
import { classifySwipe, inHorizontalScroller } from '@/lib/swipe';
import { bindingOf, releaseKeyFocus, type SkimAction } from '@/lib/keymap';
import SkimRow from './SkimRow.vue';

/**
 * 一覧モード（issue #52）。いま読んでいるフィードの未読を 1 行ずつ並べ、読む前に選り分ける。
 *
 * **カーソルは持たない**（不変条件 2）。どの行にいるかは stores/feeds.ts の entryIndex を
 * 受け取って描くだけで、行を移る・開く要求はイベントで上に投げる。既読もカーソルが
 * 乗った行まで、今と同じ仕組みで進む（「表示した時点で既読」を「カーソルが乗った」と
 * 読み替える）。並びは entries の順（entries.id 順）のまま。
 */
const props = defineProps<{
  entries: Entry[];
  /** カーソルが乗っている行 */
  cursor: number;
  /** カーソルの行の本文を開いているか（Space / 行のタップ） */
  expanded: boolean;
  /** 訳した記事で原文を出しているか（t キー。記事を移ると訳文に戻る） */
  showOriginal: boolean;
  isPinned: (entry: Entry) => boolean;
  /** カーソルの行のボタンの状態（SkimRow の actionState） */
  actionState: { urlPinned: boolean; unread: boolean };
}>();

/**
 * select … カーソルの無い行が押された（そこへ移る。open なら本文も開く）。toggle …
 * カーソルの行が押された（開閉）。左右のスワイプは一覧の外と同じくフィード送り（s / a）にする。
 * 行の上でスワイプしても記事送りにしないのは、行を移るのは縦の動きだから
 */
const emit = defineEmits<{
  select: [entryId: number, open: boolean];
  toggle: [];
  nextFeed: [];
  prevFeed: [];
  /** 末尾の「全て既読にして次へ」。Shift+S と同じ処理に回す（App.vue） */
  readAllAndNext: [];
  link: [url: string];
  /** カーソルの行のボタン。キーと同じ処理に回す（App.vue） */
  action: [action: SkimAction];
}>();

const list = ref<HTMLElement | null>(null);

/**
 * 行が押された。**マウスでカーソルの無い行を押したときは、移るだけで本文を開かない。**
 * PC では行を次々に押して選り分けるので、押すたびに本文が開くと一覧が崩れる。
 * 本文はもう一度押すか、行のボタン・Space で開く。スマホのタップは移って開く
 * （行のボタンが小さく、1 回で読み始められる方が速い）
 */
function onPress(index: number, entryId: number, mouse: boolean): void {
  if (index === props.cursor) emit('toggle');
  else emit('select', entryId, !mouse);
}

const readAllLabel = bindingOf('readAllAndNext').label;

function onReadAll(event: Event): void {
  // 押した後もフォーカスが残ると、次の Space がこのボタンの再発火になる
  releaseKeyFocus(event);
  emit('readAllAndNext');
}

function stateOf(index: number): 'active' | 'read' | 'unread' {
  return index === props.cursor ? 'active' : index < props.cursor ? 'read' : 'unread';
}

// カーソルの行を画面に入れる。開いたときは行の頭を上端に揃え、本文を読み始められる
// ようにする。アニメーションは付けない（記事送りと同じく体感遅延になる。CLAUDE.md）
watch(
  () => [props.cursor, props.expanded] as const,
  async ([cursor, expanded], previous) => {
    await nextTick();
    const row = list.value?.querySelector<HTMLElement>(`[data-row="${cursor}"]`);
    if (row === null || row === undefined) return;
    // 開いた行から別の行を押したとき（行のタップ）は、開いたまま行が変わる。
    // それも「開いた」とみなして頭を揃える
    const opened = expanded && previous !== undefined && (!previous[1] || previous[0] !== cursor);
    row.scrollIntoView({ block: opened ? 'start' : 'nearest' });
  },
  { immediate: true },
);

let touchStart: { x: number; y: number } | null = null;

function onTouchStart(event: TouchEvent): void {
  // 2 本目の指が触れた時点で捨てる（拡大の操作をフィード送りにしない）。開いた本文の
  // コードや表を横に送る指も捨てる
  touchStart =
    event.touches.length === 1 && !inHorizontalScroller(event.target, list.value)
      ? { x: event.touches[0].clientX, y: event.touches[0].clientY }
      : null;
}

function onTouchEnd(event: TouchEvent): void {
  const from = touchStart;
  touchStart = null;
  if (from === null || event.changedTouches.length !== 1) return;
  const touch = event.changedTouches[0];
  const direction = classifySwipe(touch.clientX - from.x, touch.clientY - from.y);
  if (direction === 'next') emit('nextFeed');
  else if (direction === 'prev') emit('prevFeed');
}
</script>

<template>
  <div
    ref="list"
    class="h-full overflow-y-auto overscroll-y-contain px-3 py-3 sm:px-6"
    data-testid="skim-list"
    @touchstart="onTouchStart"
    @touchend="onTouchEnd"
    @touchcancel="touchStart = null"
  >
    <ol class="mx-auto w-full max-w-[44rem]">
      <SkimRow
        v-for="(entry, index) in entries"
        :key="entry.id"
        :data-row="index"
        :entry="entry"
        :state="stateOf(index)"
        :expanded="expanded && index === cursor"
        :pinned="isPinned(entry)"
        :original="showOriginal && index === cursor"
        :action-state="index === cursor ? actionState : undefined"
        @press="onPress(index, entry.id, $event)"
        @link="emit('link', $event)"
        @action="emit('action', $event)"
      />
    </ol>
    <!--
      拾い終えた残りを流す（Shift+S）。マウスだけで選り分けを終えられるようにする。
      末尾に置くのは、一覧を見終えてから押すものだから
    -->
    <div class="mx-auto flex w-full max-w-[44rem] justify-center py-4">
      <button
        type="button"
        class="rounded border border-neutral-300 px-3 py-1.5 text-xs text-neutral-600 hover:text-neutral-900 dark:border-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-100"
        :title="`このフィードを全て既読にして次へ（${readAllLabel}）`"
        data-testid="skim-read-all"
        @click="onReadAll"
      >
        全て既読にして次のフィードへ
      </button>
    </div>
  </div>
</template>
