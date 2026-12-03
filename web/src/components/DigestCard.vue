<script setup lang="ts">
import type { DigestKind, EntryDigest } from '@shared/types';

/**
 * 要約カード（issue #51）。記事の本文の上に出し、読むか流すかを本文を開く前に決められるようにする。
 *
 * **中身は LLM の出力なので、文字として描くだけ**（v-html は使わない）。見出しは記事のまま
 * 残し、カードが見出しを置き換えることはしない（docs/DESIGN.md「見出しは要約や言い換えにしない」）。
 */
defineProps<{ digest: EntryDigest }>();

const KIND_LABELS: Record<DigestKind, string> = {
  howto: 'やってみた',
  update: 'アップデート',
  report: 'レポート',
  explain: '解説',
  other: 'その他',
};
</script>

<template>
  <section
    class="mb-4 rounded border border-neutral-200 px-3 py-2 text-sm dark:border-neutral-800"
    data-testid="digest"
  >
    <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500">
      <span
        class="rounded bg-neutral-100 px-1.5 py-0.5 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
        data-testid="digest-kind"
        >{{ KIND_LABELS[digest.kind] }}</span
      >
      <span v-for="topic in digest.topics" :key="topic">{{ topic }}</span>
    </p>
    <p class="mt-1.5" data-testid="digest-tldr">{{ digest.tldr }}</p>
    <p class="mt-1 text-neutral-600 dark:text-neutral-400" data-testid="digest-takeaway">
      → {{ digest.takeaway }}
    </p>
    <!-- 文字数が読み終えるまでの目安。分に直さないのは、同じ字数でも日本語と英語で読む速さが違うため -->
    <p class="mt-1 text-xs text-neutral-500" data-testid="digest-size">
      {{ digest.chars.toLocaleString('ja-JP') }} 字<span v-if="digest.codeBlocks > 0">
        / コード {{ digest.codeBlocks }}</span
      ><span v-if="digest.images > 0"> / 画像 {{ digest.images }}</span>
    </p>
  </section>
</template>
