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
  // Work is bounded by the input's real size: a long run of unclosed tags returns quickly.
  const huge = '<app '.repeat(200_000) + '<player ' + 'a="b" '.repeat(100_000);
  const started = Date.now();
  assert.equal(activeAppId(huge), undefined);
  assert.equal(mediaState(huge), undefined);
  assert.ok(Date.now() - started < 1_000, 'reader took too long');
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
