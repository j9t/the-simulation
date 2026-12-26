import { exec } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { VERSION } from '../site/lib/settings.js';

describe('Build', () => {
  let html;
  let source;

  before(async () => {
    await promisify(exec)('npm run build');
    html = readFileSync(new URL('../site/build/index.html', import.meta.url), 'utf8');
    source = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  }, { timeout: 120_000 });

  test('Minifies the page', () => {
    assert.ok(html.length < source.length * 0.95, `${html.length} of ${source.length} bytes`);
    assert.doesNotMatch(html, /\n\s/);
  });

  test('Keeps social markup readable for scrapers', () => {
    assert.match(html, /<head><meta /);
    assert.match(html, /<meta property="og:url" content="https:\/\/j9t\.github\.io\/a-simulation\/">/);
    assert.match(html, /<meta property="og:image" content="https:\/\/j9t\.github\.io\/a-simulation\/logo\.png">/);
  });

  test('Keeps the Content Security Policy', () => {
    assert.match(html, /<meta content="default-src 'none'[^>]+http-equiv="?Content-Security-Policy/);
  });

  test('Keeps Alpine directives', () => {
    assert.match(html, /data-x-data="?simulation/);
    assert.match(html, /data-x-for="chart in charts"/);
  });

  test('Keeps the table body that wraps Alpine rows', () => {
    assert.match(html, /<tbody><template/);
  });

  test('Publishes the license of all bundled third-party software', () => {
    const notices = readFileSync(new URL('../site/build/THIRD-PARTY-NOTICES.txt', import.meta.url), 'utf8');
    for (const path of ['@picocss/pico/LICENSE.md', '@vue/reactivity/LICENSE', '@vue/shared/LICENSE']) {
      const license = readFileSync(new URL(`../node_modules/${path}`, import.meta.url), 'utf8');
      assert.ok(notices.includes(license.trim()), `Missing the license of ${path}`);
    }
    assert.match(notices, /Copyright © 2019-2025 Caleb Porzio and contributors/);
  });

  test('Links the third-party licenses', () => {
    assert.match(source, /href="\.\/THIRD-PARTY-NOTICES\.txt"/);
  });

  test('Points assets to the GitHub Pages path', () => {
    assert.match(html, /\/a-simulation\/assets\//);
  });

  // Uses the installed Chrome, so that no browser needs to be downloaded
  describe('Page', () => {
    const problems = [];
    let browser;
    let page;
    let server;

    before(async () => {
      server = await preview({ base: '/a-simulation/', logLevel: 'silent', preview: { port: 0 } });
      browser = await chromium.launch({ channel: 'chrome' });
      // With reduced motion, lines are off at first
      page = await browser.newPage({ reducedMotion: 'reduce' });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => problems.push(err.message));
      // Includes violations of the Content Security Policy
      page.on('console', (message) => {
        if (message.type() === 'error') problems.push(message.text());
      });
      await page.goto(`${server.resolvedUrls.local[0]}#v=${VERSION}&seed=7&births=0`);
    }, { timeout: 60_000 });

    after(async () => {
      await browser?.close();
      await server?.close();
    });

    const waitForStep = (min, max = Infinity) => page.waitForFunction(([from, to]) => {
      const step = Number(document.querySelector('.status span').textContent);
      return step >= from && step <= to;
    }, [min, max]);

    test('Runs only when asked to, also after opening another link', async () => {
      const own = await browser.newPage({ reducedMotion: 'no-preference' });
      const readStep = () => own.locator('.status span').first().textContent();
      const run = own.getByRole('button', { name: 'Run', exact: true });
      await own.goto(`${server.resolvedUrls.local[0]}#seed=7`);
      await run.waitFor();
      // Long enough for several steps at the default speed
      await own.waitForTimeout(500);
      assert.strictEqual(await readStep(), '0');
      await run.click();
      await own.waitForFunction(() => Number(document.querySelector('.status span').textContent) > 0);
      await own.evaluate(() => {
        window.location.hash = 'seed=8';
      });
      await run.waitFor();
      await own.waitForTimeout(500);
      assert.strictEqual(await readStep(), '0');
      await own.close();
    });

    test('Restores settings from a link', async () => {
      assert.strictEqual(await page.locator('#seed').inputValue(), '7');
      assert.strictEqual(await page.locator('#births').isChecked(), false);
      assert.strictEqual(await page.locator('#deathAge').isChecked(), true);
    });

    test('Marks settings that come down to fear or love, also for screen readers', async () => {
      const readHints = (key) => page.locator(`#${key}`).evaluate((element) => element.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id).textContent).join(' '));
      assert.match(await readHints('generosity'), /^Love /);
      assert.match(await readHints('hoarding'), /^Fear How/);
      assert.match(await readHints('mutiny'), /^Fear or love /);
      assert.strictEqual(await page.locator('.leaning:visible', { hasText: 'Fear' }).count() > 0, true);
      assert.strictEqual(await page.locator('#regrowth-leaning').isVisible(), false);
    });

    test('Shows the version of the model in the heading', async () => {
      assert.strictEqual(await page.locator('h1').innerText(), `A Simulation Model ${VERSION}, Beta`);
    });

    test('Expands and collapses all groups of settings', async () => {
      const countOpen = () => page.locator('.settings details[open]').count();
      const all = await page.locator('.settings details').count();
      await page.getByRole('button', { name: 'Expand all' }).click();
      assert.strictEqual(await countOpen(), all);
      // Follows groups that are opened or closed one by one
      await page.locator('.settings summary').first().click();
      await page.getByRole('button', { name: 'Expand all' }).click();
      await page.getByRole('button', { name: 'Collapse all' }).click();
      assert.strictEqual(await countOpen(), 0);
      await page.getByRole('button', { name: 'Expand all' }).waitFor();
    });

    test('Steps, runs, and pauses', async () => {
      await page.getByRole('button', { name: 'Step', exact: true }).click();
      await waitForStep(1, 1);
      await page.getByRole('button', { name: 'Run', exact: true }).click();
      await waitForStep(6);
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
    });

    test('Waits after restarts, and tells that the next run uses the current settings', async () => {
      const own = await browser.newPage({ reducedMotion: 'reduce' });
      own.setDefaultTimeout(10_000);
      await own.goto(server.resolvedUrls.local[0]);
      const run = own.getByRole('button', { name: 'Run', exact: true });
      const notice = own.getByText('Ready to run with the current settings.');
      const restarts = [
        () => own.locator('#population').fill('200'),
        () => own.locator('#preset').selectOption('tribes'),
        () => own.getByRole('button', { name: 'Reset all' }).click(),
        () => own.getByRole('button', { name: 'Restart with new seed' }).click(),
        () => own.getByRole('button', { name: 'Restart', exact: true }).click()
      ];
      const readStep = () => own.locator('.status span').first().textContent();
      // Leaves a second until the first step
      await own.locator('#speed').fill('1');
      for (const restart of restarts) {
        await run.click();
        await notice.waitFor({ state: 'detached' });
        assert.strictEqual(await readStep(), '0');
        await restart();
        await run.waitFor();
        await notice.waitFor();
        assert.strictEqual(await readStep(), '0');
      }
      await own.close();
    });

    test('Ends the run when everyone died, until a restart', async () => {
      const own = await browser.newPage({ reducedMotion: 'reduce' });
      await own.goto(`${server.resolvedUrls.local[0]}#regrowth=0&births=0&population=20`);
      const run = own.getByRole('button', { name: 'Run', exact: true });
      const step = own.getByRole('button', { name: 'Step', exact: true });
      await own.locator('.speed input').fill('120');
      await run.click();
      await own.getByText('Everyone died.').waitFor({ timeout: 20_000 });
      await run.waitFor();
      assert.deepStrictEqual([await run.isDisabled(), await step.isDisabled()], [true, true]);
      await own.getByRole('button', { name: 'Restart', exact: true }).click();
      await own.getByText('Ready to run').waitFor();
      assert.deepStrictEqual([await run.isDisabled(), await step.isDisabled()], [false, false]);
      await own.close();
    });

    test('Shows the speed', async () => {
      const speed = page.locator('.speed');
      assert.match(await speed.innerText(), /10 steps per second/);
      await speed.locator('input').fill('1');
      await speed.getByText('1 step per second', { exact: true }).waitFor();
      await speed.locator('input').fill('10');
    });

    test('Shows births and deaths with the population', async () => {
      const legend = await page.locator('figure', { hasText: 'Population' }).locator('.legend').innerText();
      assert.match(legend.replace(/\s+/g, ' '), /^\d+ people [\d.]+ births per step [\d.]+ deaths per step$/);
    });

    test('Exports a report of the run', async () => {
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download report (HTML)' }).click()]);
      assert.match(download.suggestedFilename(), /^a-simulation-7-step-\d+\.html$/);
      assert.match(readFileSync(await download.path(), 'utf8'), /<img src="data:image\/png/);
    });

    test('Applies a changed setting to the run and the link', async () => {
      await page.locator('#preset').selectOption('universal');
      await waitForStep(0, 0);
      await page.waitForFunction(() => window.location.hash.includes('careEveryone=99'));
      assert.match(new URL(page.url()).hash, /seed=7/);
    });

    test('Keeps text on buttons readable in all states (WCAG 1.4.3)', async () => {
      // Reads colors through a canvas, as they come in different formats
      const measure = (button) => button.evaluate((element) => {
        const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const flatten = (...colors) => {
          for (const color of colors) {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
          }
          const [red, green, blue] = [...context.getImageData(0, 0, 1, 1).data].map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        };
        const { backgroundColor, color } = getComputedStyle(element);
        const canvas = getComputedStyle(document.documentElement).backgroundColor;
        const [dark, light] = [flatten(canvas, backgroundColor), flatten(canvas, backgroundColor, color)].sort((a, b) => a - b);
        return (light + 0.05) / (dark + 0.05);
      });
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        for (const button of await page.locator('.controls button:visible').all()) {
          const name = `${await button.textContent()} (${colorScheme})`;
          for (const [state, enter] of Object.entries({ rest: () => page.mouse.move(0, 0), hover: () => button.hover(), focus: () => button.focus() })) {
            await enter();
            await button.evaluate((element) => Promise.all(element.getAnimations().map(({ finished }) => finished)));
            const contrast = await measure(button);
            assert.ok(contrast >= 4.5, `${name}, ${state}: ${contrast.toFixed(2)}`);
          }
        }
      }
      await page.emulateMedia({ colorScheme: 'light' });
    });

    test('Tells when a device can’t keep up', async () => {
      const slow = await browser.newPage({ reducedMotion: 'reduce' });
      await slow.goto(`${server.resolvedUrls.local[0]}#size=96&population=1000`);
      const session = await slow.context().newCDPSession(slow);
      await session.send('Emulation.setCPUThrottlingRate', { rate: 10 });
      await slow.locator('.speed input').fill('120');
      await slow.getByRole('button', { name: 'Run', exact: true }).click();
      await slow.getByText('Your device can’t keep up').waitFor({ timeout: 20_000 });
      await slow.close();
    });

    test('Pauses when single steps take too long, and continues if asked to', async () => {
      const slow = await browser.newPage({ reducedMotion: 'reduce' });
      await slow.goto(`${server.resolvedUrls.local[0]}#size=96&population=1000&contactRange=10&vision=10&adulthood=0&birthCost=0&birthRate=20&need=0.1`);
      const session = await slow.context().newCDPSession(slow);
      await session.send('Emulation.setCPUThrottlingRate', { rate: 10 });
      const run = slow.getByRole('button', { name: 'Run', exact: true });
      const notice = slow.getByText('Paused, as single steps take very long');
      await run.click();
      await notice.waitFor({ timeout: 30_000 });
      const step = Number(await slow.locator('.status span').first().textContent());
      await run.click();
      await slow.waitForFunction((from) => Number(document.querySelector('.status span').textContent) >= from + 4, step, { timeout: 30_000 });
      assert.strictEqual(await notice.count(), 0);
      assert.strictEqual(await run.count(), 0);
      await slow.close();
    });

    test('Shows and hides borders', async () => {
      const readMap = () => page.locator('#map').evaluate(async (map) => {
        // Waits until the map has blended in
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return map.toDataURL();
      });
      const note = page.getByText('Borders don’t stop anyone');
      const toggle = page.getByLabel('Show borders');
      assert.strictEqual(await toggle.isChecked(), true);
      const shown = await readMap();
      await toggle.click();
      assert.notStrictEqual(await readMap(), shown);
      await note.waitFor({ state: 'hidden' });
      await toggle.click();
      await note.waitFor();
    });

    test('Pauses to show a person, and keeps them after their death', async () => {
      await page.getByRole('button', { name: 'Restart', exact: true }).click();
      await page.getByRole('button', { name: 'Run', exact: true }).click();
      await page.getByRole('button', { name: 'Select a random person' }).click();
      const run = page.getByRole('button', { name: 'Run', exact: true });
      await run.waitFor();
      const panel = page.locator('.person');
      assert.match(await panel.innerText(), /Circle of care:/);
      assert.doesNotMatch(await panel.innerText(), /Died of/);
      await page.getByLabel('Speed', { exact: true }).fill('120');
      await run.click();
      await panel.getByText(/^Died of (old age|hunger) after (about \d+ years?|less than a year)\.$/).waitFor();
      assert.match(await panel.innerText(), /Circle of care:/);
      assert.match(await page.locator('[role=status].hidden').textContent(), /^Died of/);
      await page.getByRole('button', { name: 'Clear selection' }).click();
      assert.doesNotMatch(await panel.innerText(), /Died of/);
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
    });

    test('Causes no errors', () => {
      assert.deepStrictEqual(problems, []);
    });
  });
});