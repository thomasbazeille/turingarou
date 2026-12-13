/**
 * Live settings (liveSettings.ts, /admin/settings): changed while the server runs, applied from the next game, never
 * to a game under way; the admin routes refuse a wrong token and a wrong value changes nothing.
 */
import assert from 'node:assert/strict';
import type { TableOptions } from '../src/game/GameRoom.js';
import { LIVE_DEFAULTS, liveSettings, loadLiveSettingsFromEnv, patchLiveSettings, resetLiveSettings } from '../src/game/liveSettings.js';
import { registerAdminRoutes } from '../src/adminRoutes.js';
import { finish, makeSeededRng, ManualClock, payloadEmits, test, testRoomWithHumans, withHttpServer } from './testkit.js';
import type { ChatProvider } from '../src/llm/chatClient.js';

const FAST_TABLE: TableOptions = { hostLaunch: true, chosen: { humans: 2, ais: 2, fast: true } };

console.log('live settings');

await test('a patch with one wrong value changes nothing, and says what is wrong', () => {
  resetLiveSettings();
  const r = patchLiveSettings({ fastQuestionSec: 40, ais: 9, nope: 1 });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.ok(r.errors.some((e) => e.startsWith('ais:')), r.errors.join(' | '));
    assert.ok(r.errors.some((e) => e.startsWith('nope:')), r.errors.join(' | '));
  }
  assert.equal(liveSettings().fastQuestionSec, LIVE_DEFAULTS.fastQuestionSec, 'a rejected patch was applied in part');
  assert.equal(patchLiveSettings({ paceLow: 0.9, paceHigh: 0.8 }).ok, false, 'paceLow over paceHigh was accepted');
});

await test('LIVE_SETTINGS at boot: a JSON patch over the defaults; a bad one is ignored whole', () => {
  resetLiveSettings();
  assert.deepEqual(loadLiveSettingsFromEnv('{"fastDiscussionSec":60,"botsNeverFirst":false}'), []);
  assert.equal(liveSettings().fastDiscussionSec, 60);
  assert.equal(liveSettings().botsNeverFirst, false);
  resetLiveSettings();
  assert.equal(loadLiveSettingsFromEnv('{"fastDiscussionSec":"long"}').length, 1);
  assert.equal(liveSettings().fastDiscussionSec, LIVE_DEFAULTS.fastDiscussionSec);
  assert.equal(loadLiveSettingsFromEnv('not json').length, 1);
  resetLiveSettings();
});

await test('a game started after a change runs the new lengths and AI count; one under way keeps its own', async () => {
  resetLiveSettings();
  const clock = new ManualClock();
  const { io } = payloadEmits();
  const before = await testRoomWithHumans('LS1', io, { clock, rng: makeSeededRng(3), humans: 2, table: FAST_TABLE });
  assert.equal(before.room.getState().questionEndTime, clock.now() + 30_000);
  assert.ok(patchLiveSettings({ fastQuestionSec: 40, fastDiscussionSec: 60, ais: 3 }).ok);
  const after = await testRoomWithHumans('LS2', io, { clock, rng: makeSeededRng(3), humans: 2, table: FAST_TABLE });
  assert.equal(after.room.getState().questionEndTime, clock.now() + 40_000, 'the new question length was not applied');
  assert.equal(after.room.getState().players.filter((p) => p.type === 'ai').length, 3, 'the AI count was not applied');
  await clock.advance(40_000);
  assert.equal(after.room.getState().phase, 'discussion');
  assert.equal(after.room.getState().discussionEndTime, clock.now() + 60_000, 'the new discussion length was not applied');
  assert.equal(before.room.getState().players.filter((p) => p.type === 'ai').length, 2, 'the game under way changed its AIs');
  resetLiveSettings();
});

await test('botsNeverFirst off: bots answer even when no human does; on: they give no answer', async () => {
  // Every call a different answer: two bots saying the same would be redrafted, and dropped as twins.
  let calls = 0;
  const model: ChatProvider = {
    name: 'Fake/any',
    model: 'any',
    supportsJson: true,
    chat: async () => ({ text: ['jsp un truc', 'du pain', 'un velo rouge', 'la mer'][calls++ % 4], finishReason: 'stop', latencyMs: 1, provider: 'Fake/any', model: 'any' }),
  };
  const botAnswers = async (neverFirst: boolean, id: string) => {
    resetLiveSettings();
    assert.ok(patchLiveSettings({ botsNeverFirst: neverFirst }).ok);
    const clock = new ManualClock({ flush: true });
    const { io } = payloadEmits();
    const r = await testRoomWithHumans(id, io, { clock, rng: makeSeededRng(5), humans: 2, table: FAST_TABLE, providers: [model] });
    const bots = new Set(r.room.getState().players.filter((p) => p.type !== 'human').map((p) => p.id));
    await clock.advance(29_000);
    return r.room.getState().answers.filter((a) => bots.has(a.playerId)).length;
  };
  assert.equal(await botAnswers(true, 'LS3'), 0, 'a bot answered first');
  assert.equal(await botAnswers(false, 'LS4'), 2, 'with the rule off the bots did not answer');
  resetLiveSettings();
});

await test('admin routes: 404 with no token set, 401 on a wrong one, 400 on a wrong value, applied on a right one', async () => {
  resetLiveSettings();
  let token: string | undefined;
  const logs: string[] = [];
  const used: string[] = [];
  await withHttpServer(
    (app) =>
      registerAdminRoutes<string>(app, {
        token: () => token,
        poolFor: (spec) => (spec === 'bad' ? { error: 'no usable provider' } : { pool: spec }),
        usePool: (p) => used.push(p),
        describePool: () => used.at(-1) ?? 'boot',
        log: (l) => logs.push(l),
      }),
    async (base) => {
      const post = (body: unknown, auth?: string) =>
        fetch(`${base}/admin/settings`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
      assert.equal((await fetch(`${base}/admin/settings`)).status, 404);
      token = 'secret-token-123';
      assert.equal((await fetch(`${base}/admin/settings`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
      assert.equal((await post({ ais: 3 })).status, 401);
      assert.equal((await post({ ais: 3 }, 'wrong')).status, 401);
      assert.equal(liveSettings().ais, null, 'an unauthorized patch was applied');
      assert.equal((await post({ fastQuestionSec: 5 }, token)).status, 400);
      assert.equal((await post({ llmPool: 'bad' }, token)).status, 400);
      const ok = await post({ ais: 3, llmPool: 'anthropic-sonnet-5-5' }, token);
      assert.equal(ok.status, 200);
      assert.equal(liveSettings().ais, 3);
      assert.deepEqual(used, ['anthropic-sonnet-5-5']);
      const got = (await (await fetch(`${base}/admin/settings`, { headers: { authorization: `Bearer ${token}` } })).json()) as { settings: { ais: number } };
      assert.equal(got.settings.ais, 3);
      assert.ok(logs.some((l) => l.includes('ais=3')), 'the change was not logged');
    },
    { json: true }
  );
  resetLiveSettings();
});

finish();
