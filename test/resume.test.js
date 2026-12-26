import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-resume-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-resume-hls-'));
const { store } = await import('../src/db.js');
const { ChannelRunner } = await import('../src/playout.js');
const { pickSettings } = await import('../src/picker.js');
const { preparedFor } = await import('../src/prefetch.js');

test('a channel saves where it is, and a new runner for the same program picks up that stream', () => {
  const channel = store.createChannel({ name: 'Movies' });
  const item = { id: 1, video_id: 'tt0816692', title: 'Interstellar', type: 'movie' };
  const r = Object.create(ChannelRunner.prototype);
  r.channelId = channel.id;
  const cand = { url: 'https://cdn.example/dl/abc/Interstellar.mkv', label: 'Interstellar 1080p', resolution: 1080, headers: null, picked: pickSettings(channel) };
  const info = { duration: 10140, video: { codec_name: 'h264', height: 1080 }, audio: [], subtitles: [] };
  r.saveState(item, cand, info, 1234.5, true);
  const row = store.get('SELECT * FROM playout_state WHERE channel_id = ?', channel.id);
  assert.equal(row.video_id, 'tt0816692');
  assert.equal(row.position, 1234.5);
  assert.equal(row.transcode, 1);
  // A later save replaces the row.
  r.saveState(item, cand, info, 1300, false);
  assert.equal(store.get('SELECT position FROM playout_state WHERE channel_id = ?', channel.id).position, 1300);

  // Another program on the same channel: nothing to restore.
  assert.equal(r.restoreState({ ...item, video_id: 'tt0000001' }, channel), false);
  assert.equal(preparedFor(item, channel), null);
  // The same program: the saved stream is handed to the prefetch cache, so no addon lookup or probe is needed.
  assert.equal(r.restoreState(item, channel), true);
  assert.equal(preparedFor(item, channel)?.cand.url, cand.url);
  assert.equal(preparedFor(item, channel)?.restored, true);

  // Too old to trust (debrid links expire): ignored.
  const other = store.createChannel({ name: 'Old' });
  const r2 = Object.create(ChannelRunner.prototype);
  r2.channelId = other.id;
  r2.saveState(item, { ...cand, picked: pickSettings(other) }, info, 10, false);
  store.run('UPDATE playout_state SET updated_at = ? WHERE channel_id = ?', Date.now() - 7 * 3600e3, other.id);
  assert.equal(r2.restoreState(item, other), false);
});

test('after a change to what the channel picks, the saved stream is not used again', () => {
  const item = { id: 2, video_id: 'tt0092455:5:16', title: 'TNG', type: 'series' };
  const info = { duration: 2700, video: { codec_name: 'av1', height: 1080 }, audio: [], subtitles: [] };
  const saved = (name) => {
    const channel = store.createChannel({ name });
    const r = Object.create(ChannelRunner.prototype);
    r.channelId = channel.id;
    r.saveState(item, { url: 'https://cdn.example/dl/abc/Ethics.AV1.mkv', label: 'Ethics AV1', picked: pickSettings(channel) }, info, 60, false);
    return { channel, r };
  };
  let { channel, r } = saved('Skip words');
  assert.equal(r.restoreState(item, store.updateChannel(channel.id, { options: { ...channel.options, excludeKeywords: ['AV1'] } })), false);
  ({ channel, r } = saved('Resolution'));
  assert.equal(r.restoreState(item, store.updateChannel(channel.id, { resolution: channel.resolution === 720 ? 480 : 720 })), false);
  // A change that has nothing to do with the pick still resumes.
  ({ channel, r } = saved('Name'));
  assert.equal(r.restoreState(item, store.updateChannel(channel.id, { name: 'Renamed' })), true);
});
