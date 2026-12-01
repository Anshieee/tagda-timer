const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8796';

(async () => {
  const browser = await chromium.launch({
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 600 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/announcements.json*', route => route.fulfill({ body: 'null' }));
    await page.route('**/config.json*', route => route.fulfill({ body: 'null' }));
    const ready = async () => {
      await page.waitForFunction(() => window.tagdatimer?.scramble?.scramble);
      await page.evaluate(() => document.querySelectorAll('.an-dlg[open]').forEach(dialog =>
        dialog.dispatchEvent(new Event('cancel', { cancelable: true }))));
    };
    await page.goto(base);
    await ready();
    const { normal, virtual } = await page.evaluate(async () => {
      const app = tagdatimer;
      const { Solves } = await import('/js/db.js');
      const normal = app.session.id;
      await app.setSetting('inputMode', 'virtual');
      const virtual = app.session.id;
      await Solves.putMany(Array.from({ length: 160 }, (_, i) => ({
        id: `vcube-fixture-${i}`, sessionId: i % 2 ? normal : virtual, event: '333', mode: 'wca',
        timeMs: 39900 + i, penalty: 'none', createdAt: Date.now() - 1000 + i, scramble: 'U R',
      })));
      await app.reload();
      for (const [key, value] of Object.entries({
        inspection: true, focusMode: true, virtualCamera: { latitude: 0, longitude: 0 },
        virtualOrientation: '', virtualBindings: { KeyA: "U'", KeyB: "R'" }, solveAnimations: false,
      })) await app.setSetting(key, value);
      app.setCustomScrambles(Array(6).fill('R U'));
      return { normal, virtual };
    });
    assert.notEqual(normal, virtual);
    await page.waitForFunction(() => document.querySelector('#vcube-holder twisty-player') &&
      tagdatimer.solves.length === 80 && tagdatimer.scramble.scramble === 'R U');

    const stageBounds = readout => page.evaluate(selector => {
      const box = id => {
        const { top, bottom, left, right, width, height } = document.querySelector(id).getBoundingClientRect();
        return { top, bottom, left, right, width, height };
      };
      return { frame: box('#vcube-frame'), clock: box(selector),
        stage: box('#timer-zone'), scramble: box('#scramble-zone'), height: innerHeight };
    }, readout);
    const checkBounds = async (label, readout = '#timer-display') => {
      const { frame, clock, height, stage, scramble } = await stageBounds(readout);
      assert.ok(frame.width >= 60 && frame.height >= 60 && clock.height > 0, `${label} has a visible cube and clock`);
      assert.ok(frame.top >= Math.max(stage.top, scramble.bottom) - 2 && frame.bottom <= height + 1,
        `${label} cube stays below the scramble and inside the viewport: ${JSON.stringify({ frame, stage, scramble })}`);
      assert.ok(clock.top >= stage.top - 2 && clock.bottom <= height + 1, `${label} clock stays in the viewport`);
      assert.ok(frame.right <= clock.left + 1 || frame.bottom <= clock.top + 1,
        `${label} cube stays clear of the clock`);
      return frame;
    };

    let count = 80;
    for (const [width, height] of [[1366, 768], [1024, 600], [800, 600], [390, 740], [360, 640]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(phone => document.body.classList.contains('ph') === phone &&
        tagdatimer.scramble?.scramble === 'R U', width <= 640);
      await page.evaluate(() => document.fonts.ready);
      const label = `${width}x${height}`;
      const idle = await checkBounds(`${label} idle`);
      await page.keyboard.press('Space');
      await page.waitForSelector('#inspect-readout', { state: 'visible' });
      const inspection = await checkBounds(`${label} inspecting`, '#inspect-readout');
      await page.keyboard.press('a');
      await page.waitForSelector('body.timing');
      const running = await checkBounds(`${label} timing`);
      for (const frame of [inspection, running]) assert.ok(Math.abs(frame.top - idle.top) <= 3,
        `${label} cube does not jump: ${JSON.stringify({ idle, inspection, running })}`);
      await page.keyboard.press('b');
      await page.waitForFunction(n => tagdatimer.solves.length === n &&
        !document.querySelector('#virtual-tps').hidden, ++count);
      await checkBounds(`${label} finished`);
      assert.equal(await page.evaluate(() => tagdatimer.solves.at(-1).virtualTurns), 2);
      assert.match(await page.locator('#virtual-tps').textContent(), /2 turns · \d+\.\d{2} TPS/);
    }
    assert.equal(await page.evaluate(() => tagdatimer.session.id), virtual);
    await page.setViewportSize({ width: 1024, height: 600 });
    await page.evaluate(id => tagdatimer.switchSession(id), normal);
    assert.equal(await page.locator('body').getAttribute('data-input'), 'timer');
    assert.ok(await page.locator('#vcube-wrap').isHidden());
    assert.equal(await page.evaluate(() => tagdatimer.solves.length), 80);

    await page.locator('#btn-stats').click();
    const scope = page.getByRole('combobox', { name: 'Statistics session' });
    const cell = name => page.locator('#drawer .big-stats .bs').filter({
      has: page.locator('.bs-k').getByText(name, { exact: true }),
    }).first().locator('.bs-v');
    await scope.selectOption({ label: 'All virtual cube sessions' });
    await page.getByText('Average TPS', { exact: true }).waitFor();
    assert.equal(await cell('solves').textContent(), String(count));
    assert.ok(Number(await cell('Best TPS').textContent()) > 0);
    await scope.selectOption({ label: 'All non-virtual sessions' });
    await page.getByText('Average TPS', { exact: true }).waitFor({ state: 'detached' });
    assert.equal(await cell('solves').textContent(), '80');

    await page.evaluate(id => tagdatimer.switchSession(id), virtual);
    await page.waitForFunction(id => tagdatimer.solves.at(-1)?.sessionId === id &&
      !document.querySelector('#virtual-tps').hidden, virtual);
    await page.reload();
    await ready();
    await page.waitForFunction(id => tagdatimer.session.id === id &&
      tagdatimer.solves.at(-1)?.virtualTurns === 2 && !document.querySelector('#virtual-tps').hidden, virtual);

    // A short keyboard solve can still be awaiting confirmation during a mode switch.
    await page.evaluate(async id => {
      await tagdatimer.switchSession(id);
      for (const [key, value] of Object.entries({
        inspection: false, holdTime: 0, confirmShortSolves: true, misfireMs: 3000,
      })) await tagdatimer.setSetting(key, value);
    }, normal);
    await page.keyboard.press('Space');
    await page.waitForSelector('body.timing');
    await page.keyboard.press('Space');
    const misfire = page.locator('#toasts .toast').filter({ hasText: 'misfire? Discard it?' });
    await misfire.waitFor();
    await page.evaluate(id => tagdatimer.switchSession(id), virtual);
    await misfire.getByRole('button', { name: 'cancel', exact: true }).click();
    await page.waitForFunction(async id => {
      const { Solves } = await import('/js/db.js');
      const solves = await Solves.bySession(id);
      return solves.length === 81 && solves.at(-1).virtualTurns == null;
    }, normal);
    assert.equal(await page.evaluate(() => tagdatimer.solves.length), count);
    assert.deepEqual(errors, []);
    console.log('Virtual sessions, TPS, reload and solve layout passed on five viewport sizes.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
