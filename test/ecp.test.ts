import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeAppId, mediaState } from '../src/ecp.js';

test('activeAppId reads the app id, and nothing on the Home screen', () => {
  const dev = '<?xml version="1.0" encoding="UTF-8" ?>\n<active-app>\n\t<app id="dev" type="appl" version="4.55.0">App</app>\n</active-app>\n';
  assert.equal(activeAppId(dev), 'dev');
  assert.equal(activeAppId('<active-app>\n\t<app>Roku</app>\n</active-app>'), undefined);
  // A screensaver over an app: the app is still the active one.
  assert.equal(activeAppId('<active-app><app id="12345" type="appl">X</app><screensaver id="55545" type="ssvr">S</screensaver></active-app>'), '12345');
});

test('mediaState reads the player state', () => {
  const play = '<player error="false" state="play"><plugin bandwidth="1 bps" id="dev" name="App"/><position>1200 ms</position></player>';
  assert.equal(mediaState(play), 'play');
  assert.equal(mediaState('<player error="false" state="close"/>'), 'close');
  assert.equal(mediaState('<player error="false"/>'), undefined);
});

test('readers return undefined for garbage, truncated and huge input', () => {
  for (const xml of ['', 'not xml', '<app id="dev', '<player state="pl', '<<<<>>>>', '\u0000￿']) {
    assert.equal(activeAppId(xml), undefined);
    assert.equal(mediaState(xml), undefined);
  }
  // Worst case for each reader: matching tags without the attribute, filling the 64 KiB window and more.
  for (const [read, tag] of [[activeAppId, '<app a="b">'], [mediaState, '<player a="b">']] as const) {
    const started = Date.now();
    assert.equal(read(tag.repeat(200_000)), undefined);
    assert.ok(Date.now() - started < 1_000, `${tag.trim()} reader took too long`);
  }
});

test('values are limited to safe characters', () => {
  assert.equal(activeAppId('<app id="../../x">X</app>'), undefined);
  assert.equal(mediaState('<player state="play&quot;"/>'), undefined);
});

test('readers match the real attribute, not one that ends the same way', () => {
  assert.equal(activeAppId('<app data-id="evil" id="dev">X</app>'), 'dev');
  assert.equal(mediaState('<player prestate="play" state="pause"/>'), 'pause');
});

test('readers match the tag name exactly', () => {
  assert.equal(activeAppId('<app-x id="evil"/><app id="dev">X</app>'), 'dev');
  assert.equal(mediaState('<player-x state="play"/><player state="pause"/>'), 'pause');
});

test('reader work grows linearly: 4x the unclosed tags takes far less than 16x the time', () => {
  const time = (n: number) => {
    const xml = '<app a="b">'.repeat(n); // every tag is read: the reader's slowest input
    const t = process.hrtime.bigint();
    for (let k = 0; k < 5; k++) activeAppId(xml);
    return Number(process.hrtime.bigint() - t);
  };
  time(1000); // warm up
  const ratio = time(5900) / time(1475);
  assert.ok(ratio < 8, `ratio ${ratio.toFixed(1)}`);
});
