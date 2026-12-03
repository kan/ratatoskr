<script setup lang="ts">
import { computed } from 'vue';
import type { Entry } from '@shared/types';
import { KIND_LABELS, sizeLabel } from '@/lib/digest';
import { repairBrokenImage } from '@/lib/image-repair';
import { linkFromClick } from '@/lib/links';
import { skimOf } from '@/lib/skim';
import { shownText } from '@/lib/translation';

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
  pinned: boolean;
  /** 訳した記事で原文を出しているか（t キー。カーソルの行にだけ立つ） */
  original: boolean;
}>();

const emit = defineEmits<{ press: []; link: [url: string] }>();

const shown = computed(() => shownText(props.entry, props.original));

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
      @click="emit('press')"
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
