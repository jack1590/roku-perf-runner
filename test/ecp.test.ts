import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeAppId, mediaState, sceneRootCount } from '../src/ecp.js';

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
  // A loose wall-clock bound: about 1 ms here; a scan that went back over the input would take seconds.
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

test('readers return undefined for input that is not a string', () => {
  for (const x of [undefined, null, 5, {}, ['<app id="dev">']]) {
    assert.equal(activeAppId(x as unknown as string), undefined);
    assert.equal(mediaState(x as unknown as string), undefined);
  }
});

test('sceneRootCount reads the root node count of query/sgnodes/roots', () => {
  const up = '<?xml version="1.0" encoding="UTF-8" ?>\n<sgnodes>\n\t<channel-id>dev</channel-id>\n\t<Root_Nodes node-count="8">\n\t\t<Default children="0" />\n\t</Root_Nodes>\n</sgnodes>';
  assert.equal(sceneRootCount(up), 8);
  assert.equal(sceneRootCount('<sgnodes><Root_Nodes node-count="0"></Root_Nodes></sgnodes>'), 0);
  for (const xml of ['', 'nope', '<Root_Nodes node-count="-1">', '<Root_Nodes node-count="1e9">', '<Root_Nodes node-count="12345678">', '<Root_Nodes>']) {
    assert.equal(sceneRootCount(xml), undefined, xml);
  }
});

test('sceneRootCount: garbage, truncated, huge and non-string input give undefined', () => {
  for (const xml of ['', 'not xml', '<Root_Nodes node-count="3', '<<<<>>>>', '\u0000\uffff', undefined, null, 5, {}]) {
    assert.equal(sceneRootCount(xml as never), undefined);
  }
  const started = Date.now();
  assert.equal(sceneRootCount('<Root_Nodes a="b">'.repeat(200_000)), undefined);
  assert.ok(Date.now() - started < 1_000, 'Root_Nodes reader took too long');
});
