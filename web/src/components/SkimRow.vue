<script setup lang="ts">
import { computed } from 'vue';
import type { Entry } from '@shared/types';
import { KIND_LABELS, sizeLabel } from '@/lib/digest';
import { repairBrokenImage } from '@/lib/image-repair';
import { bindingOf, releaseKeyFocus, type SkimAction } from '@/lib/keymap';
import { linkFromClick } from '@/lib/links';
import { skimOf } from '@/lib/skim';
import { shownText } from '@/lib/translation';
import { httpHref } from '@/lib/url';

/**
 * 一覧モード（issue #52）の 1 行。
 *
 * **行を部品に分けているのは、j / k で描き直す行を 2 つに絞るため。** カーソルの位置は
 * 行ごとの state（真偽や文字列）に畳んで渡すので、カーソルが動いて props が変わるのは
 * カーソルが外れた行と乗った行だけになる。1 つのテンプレートで全行がカーソルを読むと、
 * キーを押すたびに全行の目安と表記を組み直すことになる（キーから次の表示までの遅延が
 * 最優先。CLAUDE.md）
 */
const props = defineProps<{
  entry: Entry;
  /** active … カーソルの行、read … カーソルより上（既読）、unread … まだ */
  state: 'active' | 'read' | 'unread';
  /** この行の本文を開いているか */
  expanded: boolean;
  /** 📌 の目印を出すか。記事内のリンクをピンしたときも立つ（stores/pins.ts の isMarked） */
  pinned: boolean;
  /** 訳した記事で原文を出しているか（t キー。カーソルの行にだけ立つ） */
  original: boolean;
  /**
   * カーソルの行のボタンの状態。p と u が見るものと同じ判定で、App.vue が渡す。
   * ピンのボタンは記事の URL のピンだけを見る（目印の pinned はリンクのピンでも立つので、
   * それで「外す」と出すと、押したときに記事のピンを足すことになる）
   */
  actionState?: { urlPinned: boolean; unread: boolean };
}>();

/**
 * action … カーソルの行のボタンが押された。中身はキーの Action そのもので、処理は
 * キーと同じ経路（App.vue の handle）を通る。ボタンの側では何もしない
 */
const emit = defineEmits<{
  /** 行が押された。mouse … マウスで押したか（SkimList が開くかどうかを決める） */
  press: [mouse: boolean];
  link: [url: string];
  action: [action: SkimAction];
}>();

/**
 * 直前に行を押した指の種類。click の pointerType はブラウザによって無いことがあるので、
 * pointerdown でも拾っておく。どちらも無いときはタッチとみなす（行を押せば開く、従来の動き）。
 * ペンもタッチ側に寄せる（押して読み始める操作に近い）
 */
let pressedWithMouse = false;

function onPointerDown(event: PointerEvent): void {
  pressedWithMouse = event.pointerType === 'mouse';
}

function onPress(event: MouseEvent): void {
  // 押した行と離した行が違うと click が来ず、前の値が残る。click 自身が持つ種類を優先する
  const mouse =
    event instanceof PointerEvent && event.pointerType !== ''
      ? event.pointerType === 'mouse'
      : pressedWithMouse;
  pressedWithMouse = false;
  emit('press', mouse);
}

const shown = computed(() => shownText(props.entry, props.original));

/**
 * カーソルの行に出す、記事への操作（issue #52 の追加要望）。キーでしかできなかった操作を
 * マウスでもできるようにする。title には割り当てたキーを添える（keymap.ts から引く）
 */
const actions = computed(() => {
  const urlPinned = props.actionState?.urlPinned ?? false;
  const unread = props.actionState?.unread ?? false;
  const items: { action: SkimAction; label: string; hint: string; on?: boolean }[] = [
    {
      action: 'pageDown',
      label: props.expanded ? '本文を閉じる' : '本文を開く',
      hint: '本文をこの行の下に開く / 閉じる',
    },
  ];
  // ピン・元記事・ブクマは URL が要る。URL を配らないフィードでは出さない（押しても何も起きない）
  if (props.entry.url !== null) {
    items.push({
      action: 'togglePin',
      label: urlPinned ? 'ピンを外す' : 'ピン',
      hint: 'ピンする / 外す',
      on: urlPinned,
    });
    // 元記事は http / https に限って開く（App.vue の shownEntryHref）。開けない記事では出さない
    if (httpHref(props.entry.url) !== null) {
      items.push({ action: 'openOriginal', label: '元記事', hint: '元記事を新しいタブで開く' });
    }
    items.push({ action: 'bookmarkEntry', label: 'ブクマ', hint: '外部ブックマークに送る' });
  }
  if (props.entry.translation !== undefined) {
    items.push({
      action: 'toggleTranslation',
      label: props.original ? '訳文' : '原文',
      hint: '訳文と原文を切り替える',
    });
  }
  items.push(
    { action: 'toggleLinkList', label: 'リンク', hint: '記事内のリンク一覧を開く' },
    // 押した後は済んだことを出す。行の見た目は変わらないので、出さないと効いたか分からない
    {
      action: 'markUnread',
      label: unread ? '未読に戻した' : '未読に戻す',
      hint: 'この記事を未読に戻す',
      on: unread,
    },
  );
  return items.map((item) => ({
    ...item,
    hint: `${item.hint}（${bindingOf(item.action).label}）`,
  }));
});

function runAction(event: Event, action: SkimAction): void {
  // 押した後もフォーカスが残ると、次の Space がこのボタンの再発火になる
  releaseKeyFocus(event);
  emit('action', action);
}

/** 要約カードが無いときの目安。本文を文字列のまま数える（lib/skim.ts） */
const skim = computed(() =>
  props.entry.digest === undefined ? skimOf(props.entry, shown.value.body) : null,
);

function onBodyClick(event: MouseEvent): void {
  const url = linkFromClick(event);
  if (url !== null) emit('link', url);
}

function onLoadError(event: Event): void {
  if (event.target instanceof HTMLImageElement) repairBrokenImage(event.target);
}
</script>

<template>
  <li class="border-b border-neutral-200 dark:border-neutral-800">
    <!--
      行はボタンにしない。開いた本文（リンクを含む）を中に持つので、ボタンの中に
      リンクを入れることになる。押せる範囲は見出しと目安の部分だけにする
    -->
    <div
      role="button"
      tabindex="-1"
      class="cursor-pointer border-l-2 px-3 py-2"
      :class="
        state === 'active'
          ? 'border-amber-600 bg-neutral-100 dark:border-amber-500 dark:bg-neutral-900'
          : state === 'read'
            ? 'border-transparent text-neutral-400 dark:text-neutral-600'
            : 'border-transparent'
      "
      :data-testid="`skim-row-${entry.id}`"
      :data-active="state === 'active' ? 'true' : undefined"
      @pointerdown="onPointerDown"
      @pointercancel="pressedWithMouse = false"
      @click="onPress"
    >
      <p class="text-sm" :class="state === 'active' ? 'font-bold' : ''">
        <span
          v-if="pinned"
          class="mr-1 text-amber-600 dark:text-amber-500"
          :data-testid="`skim-pinned-${entry.id}`"
          title="ピン済み"
          >📌</span
        >{{ shown.title || '(無題)' }}
      </p>
      <template v-if="entry.digest">
        <p class="mt-1 text-xs" :data-testid="`skim-digest-${entry.id}`">
          <span
            class="mr-1.5 rounded bg-neutral-100 px-1.5 py-0.5 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
            >{{ KIND_LABELS[entry.digest.kind] }}</span>{{ entry.digest.tldr }}
        </p>
        <p class="mt-0.5 text-xs text-neutral-500">{{ sizeLabel(entry.digest) }}</p>
      </template>
      <template v-else-if="skim">
        <!-- 要約カードが無ければ、本文の書き出しと機械的な値だけを出す（AI は使わない） -->
        <p
          v-if="skim.lead !== ''"
          class="mt-1 line-clamp-2 text-xs text-neutral-600 dark:text-neutral-400"
          :data-testid="`skim-lead-${entry.id}`"
        >
          {{ skim.lead }}
        </p>
        <p class="mt-0.5 text-xs text-neutral-500">{{ skim.size }}</p>
      </template>
    </div>
    <!--
      カーソルの行にだけ出す。押せる行（上の div）の外に置くのは、ボタンを押した
      クリックが行の開閉に化けないようにするため
    -->
    <div
      v-if="state === 'active'"
      class="flex flex-wrap gap-1.5 border-l-2 border-amber-600 bg-neutral-100 px-3 pb-2 dark:border-amber-500 dark:bg-neutral-900"
      :data-testid="`skim-actions-${entry.id}`"
    >
      <button
        v-for="item in actions"
        :key="item.action"
        type="button"
        class="rounded border px-2 py-0.5 text-xs"
        :class="
          item.on
            ? 'border-amber-600 text-amber-700 dark:border-amber-500 dark:text-amber-400'
            : 'border-neutral-300 text-neutral-600 hover:text-neutral-900 dark:border-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-100'
        "
        :title="item.hint"
        :data-testid="`skim-action-${item.action}`"
        @click="runAction($event, item.action)"
      >
        {{ item.label }}
      </button>
    </div>
    <!-- body は取り込み時にサーバ側でサニタイズ済み（CLAUDE.md の不変条件 4） -->
    <!-- eslint-disable-next-line vue/no-v-html -->
    <div
      v-if="expanded"
      class="article-body px-3 pt-2 pb-6"
      :data-testid="`skim-body-${entry.id}`"
      @error.capture="onLoadError"
      @click="onBodyClick"
      @auxclick="onBodyClick"
      v-html="shown.body"
    ></div>
  </li>
</template>
