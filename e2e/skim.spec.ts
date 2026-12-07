import { expect, test } from '@playwright/test';
import { mockApi, openApp } from './fixtures';

/**
 * 一覧モード（issue #52）。未読を 1 行ずつ並べ、読む前に選り分ける。
 * カーソルは stores/feeds.ts が持ったままで、一覧はそれを描くだけ（不変条件 2）。
 */

const SEND_TIMEOUT = 15_000;

const CARD = {
  kind: 'update' as const,
  topics: ['Lambda'],
  tldr: 'Lambda の新しい実行環境が出た。',
  takeaway: '移行は不要。',
  chars: 1500,
  codeBlocks: 0,
  images: 1,
};

test('一覧モードのフィードは未読を行で並べ、j / k で移り、Space で行の下に本文を開く', async ({
  page,
}) => {
  const recorder = await mockApi(page, { feeds: { 1: { view: 'list' } }, digests: { 11: CARD } });
  await openApp(page);

  const first = page.getByTestId('skim-row-11');
  const second = page.getByTestId('skim-row-12');
  await expect(first).toHaveAttribute('data-active', 'true');
  // 要約カードがあれば種別と tldr、無ければ本文の書き出しと機械的な値
  await expect(page.getByTestId('skim-digest-11')).toHaveText(/アップデート\s*Lambda の新しい/u);
  await expect(first).toContainText('1,500 字 / 画像 1');
  await expect(page.getByTestId('skim-lead-12')).toBeVisible();
  await expect(page.getByTestId('reader')).toBeHidden();

  await page.keyboard.press(' ');
  await expect(page.getByTestId('skim-body-11')).toBeVisible();
  await page.keyboard.press(' ');
  await expect(page.getByTestId('skim-body-11')).toBeHidden();

  // 開いたまま行を移ると閉じる
  await page.keyboard.press(' ');
  await page.keyboard.press('j');
  await expect(second).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('skim-body-11')).toBeHidden();

  // 既読はカーソルが乗った行まで進む
  await expect
    .poll(() => recorder.readMarks, { timeout: SEND_TIMEOUT })
    .toContainEqual({ feedId: 1, watermark: 12 });

  // p はカーソルの行の記事をピンする
  await page.keyboard.press('p');
  await expect(page.getByTestId('skim-pinned-12')).toBeVisible();

  // 最後の行から j で次のフィードへ。夕刊は通常の表示
  await page.keyboard.press('j');
  await expect(page.getByTestId('entry-title')).toHaveText('夕刊の 1 本目');
  await expect(page.getByTestId('skim-list')).toBeHidden();
});

test('カーソルの行には、キーでしかできなかった操作のボタンを出す', async ({ page }) => {
  const recorder = await mockApi(page, {
    feeds: { 1: { view: 'list' } },
    translations: { 11: { title: '朝刊の 1 本目（訳）', body: '<p>訳した本文</p>' } },
  });
  await openApp(page);

  // カーソルの行にだけ出す
  const actions = page.getByTestId('skim-actions-11');
  await expect(actions).toBeVisible();
  await expect(page.getByTestId('skim-actions-12')).toBeHidden();
  // 割り当てたキーを添える
  await expect(actions.getByTestId('skim-action-togglePin')).toHaveAttribute('title', /（p）/u);

  await actions.getByTestId('skim-action-pageDown').click();
  await expect(page.getByTestId('skim-body-11')).toContainText('訳した本文');
  await expect(actions.getByTestId('skim-action-pageDown')).toHaveText('本文を閉じる');

  await actions.getByTestId('skim-action-toggleTranslation').click();
  await expect(page.getByTestId('skim-row-11')).toContainText('朝刊の 1 本目');
  await expect(page.getByTestId('skim-row-11')).not.toContainText('（訳）');

  await actions.getByTestId('skim-action-togglePin').click();
  await expect(page.getByTestId('skim-pinned-11')).toBeVisible();
  await expect(actions.getByTestId('skim-action-togglePin')).toHaveText('ピンを外す');

  await actions.getByTestId('skim-action-markUnread').click();
  await expect(actions.getByTestId('skim-action-markUnread')).toHaveText('未読に戻した');
  await expect
    .poll(() => recorder.unreadCalls, { timeout: SEND_TIMEOUT })
    .toContainEqual({ entryId: 11, unread: true });

  await actions.getByTestId('skim-action-toggleLinkList').click();
  await expect(page.getByTestId('link-close')).toBeVisible();
});

test('行のピンのボタンは、記事内のリンクのピンでは「外す」にならない', async ({ page }) => {
  await mockApi(page, {
    feeds: { 1: { view: 'list' } },
    bodies: { 11: '<p><a href="https://example.com/ref">参考</a></p>' },
  });
  await openApp(page);

  // 記事内のリンクだけをピンすると、行の 📌 は立つが、ボタンは記事のピンを立てる側のまま
  await page.keyboard.press('l');
  await page.keyboard.press('j');
  await page.keyboard.press('p');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('skim-pinned-11')).toBeVisible();
  await expect(page.getByTestId('skim-actions-11').getByTestId('skim-action-togglePin')).toHaveText(
    'ピン',
  );
});

test('一覧モードの l は、行を開いていなくてもカーソルの記事の本文のリンクを並べる', async ({
  page,
}) => {
  await mockApi(page, {
    feeds: { 1: { view: 'list' } },
    bodies: { 11: '<p><a href="https://example.com/ref">参考</a></p>' },
  });
  await openApp(page);
  await expect(page.getByTestId('skim-row-11')).toHaveAttribute('data-active', 'true');

  await page.keyboard.press('l');
  await expect(page.getByRole('link', { name: '参考' })).toBeVisible();
});

test('c はこのフィードの表示を一時的に切り替え、フィードを移ると設定に戻る', async ({ page }) => {
  const recorder = await mockApi(page);
  await openApp(page);
  await expect(page.getByTestId('entry-title')).toHaveText('朝刊の 1 本目');

  await page.keyboard.press('c');
  await expect(page.getByTestId('skim-row-11')).toHaveAttribute('data-active', 'true');
  await page.keyboard.press('c');
  await expect(page.getByTestId('entry-title')).toHaveText('朝刊の 1 本目');

  await page.keyboard.press('c');
  await page.keyboard.press('s');
  await expect(page.getByTestId('entry-title')).toHaveText('夕刊の 1 本目');
  await page.keyboard.press('a');
  await expect(page.getByTestId('skim-list')).toBeHidden();
  // 一時的な切り替えは保存しない
  expect(recorder.updates).toEqual([]);
});

test('購読管理画面の「一覧」で保存し、新着の多いフィードには要約カードとまとめて勧める', async ({
  page,
}) => {
  const recorder = await mockApi(page, { feeds: { 1: { digestSuggested: true } } });
  await openApp(page);
  await page.keyboard.press('m');

  await expect(page.getByTestId('manage-digest-hint-1')).toContainText('「一覧」');
  await page.getByTestId('manage-view-1').click();
  await expect.poll(() => recorder.updates).toContainEqual({ id: 1, params: { view: 'list' } });
  await expect(page.getByTestId('manage-view-1')).toHaveAttribute('aria-pressed', 'true');

  // 読んでいる最中のフィードは、閉じたらその場で一覧になる
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('skim-row-11')).toBeVisible();
});

test('マウスで別の行を押すと移るだけで本文は開かず、もう一度押すと開く', async ({ page }) => {
  // PC では行を次々に押して選り分ける。押すたびに開くと一覧が崩れる
  // （スマホのタップは移って開く。e2e/mobile.spec.ts）
  const recorder = await mockApi(page, { feeds: { 1: { view: 'list' } } });
  await openApp(page);

  const second = page.getByTestId('skim-row-12');
  await second.click();
  await expect(second).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('skim-body-12')).toBeHidden();
  // 移っただけでも、カーソルが乗った行までは既読になる
  await expect
    .poll(() => recorder.readMarks, { timeout: SEND_TIMEOUT })
    .toContainEqual({ feedId: 1, watermark: 12 });

  await second.click();
  await expect(page.getByTestId('skim-body-12')).toBeVisible();
});

test('一覧の末尾のボタンで、このフィードを全て既読にして次へ進む（Shift+S と同じ）', async ({
  page,
}) => {
  const recorder = await mockApi(page, { feeds: { 1: { view: 'list' } } });
  await openApp(page);
  await expect(page.getByTestId('skim-row-11')).toHaveAttribute('data-active', 'true');

  const readAll = page.getByTestId('skim-read-all');
  await expect(readAll).toHaveAttribute('title', /（Shift\+S）/u);
  await readAll.click();

  await expect(page.getByTestId('entry-title')).toHaveText('夕刊の 1 本目');
  await expect
    .poll(() => recorder.readMarks, { timeout: SEND_TIMEOUT })
    .toContainEqual({ feedId: 1, watermark: 12 });
});
