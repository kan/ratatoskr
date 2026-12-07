import { expect, test } from '@playwright/test';
import { mockApi, openApp } from './fixtures';

/**
 * 翻訳の切り替え（issue #42）と、読み方のデータ（issue #43）。
 */

test('訳した記事は訳文で出し、t で原文に切り替え、記事を移ると訳文に戻る', async ({ page }) => {
  await mockApi(page, {
    translations: { 11: { title: '朝刊の 1 本目（訳）', body: '<p>訳した本文</p>' } },
  });
  await openApp(page);

  const title = page.getByTestId('entry-title');
  await expect(title).toHaveText('朝刊の 1 本目（訳）');
  await expect(page.getByText('訳した本文')).toBeVisible();
  await expect(page.getByTestId('entry-translated')).toBeVisible();

  await page.keyboard.press('t');
  await expect(title).toHaveText('朝刊の 1 本目');
  await expect(page.getByTestId('entry-translated')).toBeHidden();

  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await expect(title).toHaveText('朝刊の 1 本目（訳）');
});

test('要約カードは本文の上に文字として出し、見出しは記事のまま残す（issue #51）', async ({
  page,
}) => {
  await mockApi(page, {
    digests: {
      11: {
        kind: 'howto',
        topics: ['Lambda', 'S3'],
        tldr: '<b>S3</b> のイベントで Lambda を動かした。',
        takeaway: '設定は 3 か所で済む。',
        chars: 3200,
        codeBlocks: 2,
        images: 0,
      },
    },
  });
  await openApp(page);

  await expect(page.getByTestId('entry-title')).toHaveText('朝刊の 1 本目');
  const card = page.getByTestId('digest');
  await expect(card.getByTestId('digest-kind')).toHaveText('やってみた');
  await expect(card).toContainText('Lambda');
  // LLM の出力はタグとして解釈しない
  await expect(card.getByTestId('digest-tldr')).toHaveText(
    '<b>S3</b> のイベントで Lambda を動かした。',
  );
  await expect(card.getByTestId('digest-size')).toHaveText('3,200 字 / コード 2');

  // カードの無い記事には出さない
  await page.keyboard.press('j');
  await expect(page.getByTestId('entry-title')).toHaveText('朝刊の 2 本目');
  await expect(page.getByTestId('digest')).toBeHidden();
});

test('記事を移ると表示していた時間を、v で元記事を開いたことを送る', async ({ page, context }) => {
  const api = await mockApi(page);
  await openApp(page);
  await expect(page.getByTestId('entry-title')).toHaveText('朝刊の 1 本目');

  // 新しいタブは開かせて閉じる（元記事の URL はモックしていない）
  context.on('page', (opened) => void opened.close());
  await page.keyboard.press('v');
  await page.waitForTimeout(1_500);
  await page.keyboard.press('j');
  // 読み方のデータは溜めてから送る。タブを離れた時点で出し切るので、それを起こす
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  await expect
    .poll(() => api.events.map((event) => event.kind).sort(), { timeout: 10_000 })
    .toEqual(['dwell', 'open']);
  const dwell = api.events.find((event) => event.kind === 'dwell');
  expect(dwell).toMatchObject({ entryId: 11, feedId: 1 });
  expect(dwell?.kind === 'dwell' && dwell.seconds).toBeGreaterThanOrEqual(1);
});

test('バーの「開く」はリンクで、Ctrl+クリックで開いても元記事を開いたことを送る', async ({
  page,
  context,
}) => {
  // 裏のタブで開けるのはブラウザ自身が開くリンクだけ。window.open では必ず前面に出る
  // 開いたタブは page の外なので mockApi では受けられない。外へ取りに行かせない
  await context.route(/^https:\/\/example\.com\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: '' }),
  );
  const api = await mockApi(page);
  await openApp(page);
  await expect(page.getByTestId('entry-title')).toHaveText('朝刊の 1 本目');

  const link = page.getByTestId('bottom-open');
  await expect(link).toHaveAttribute('href', 'https://example.com/1/entries/11');
  await expect(link).toHaveAttribute('target', '_blank');

  context.on('page', (opened) => void opened.close());
  await link.click({ modifiers: ['ControlOrMeta'] });
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  await expect
    .poll(() => api.events.filter((event) => event.kind === 'open'), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ kind: 'open', entryId: 11 })]);
});
