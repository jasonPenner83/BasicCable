// Basic Cable web UI — no build step, no framework.

const $view = document.getElementById('view');
const state = { info: null, offset: 0, tz: undefined, view: null, timers: [] };
const MIN = 60000;
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// ---------------------------------------------------------------- helpers

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg, error = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast' + (error ? ' error' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, error ? 6000 : 2500);
}

async function busy(btn, fn) {
  const label = btn?.textContent;
  if (btn) { btn.disabled = true; btn.replaceChildren(h('span', { class: 'spin' }), ' ', label); }
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

const now = () => Date.now() + state.offset;
const fmtTime = (ms, opts = {}) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: state.tz, ...opts });
const fmtDay = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: state.tz });
function dur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}
const poster = (src, cls = 'ph') => (src ? h('img', { src, alt: '', loading: 'lazy', onerror: (e) => e.target.replaceWith(h('div', { class: cls })) }) : h('div', { class: cls }));
function every(ms, fn) { fn(); state.timers.push(setInterval(fn, ms)); }

function openModal(...content) {
  const m = document.getElementById('modal');
  document.getElementById('modal-card').replaceChildren(...content);
  m.hidden = false;
}
function closeModal() { document.getElementById('modal').hidden = true; }
document.getElementById('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

/** `ref` is a channel's id, or for a restricted channel the id with its key (channel.ref from the API). */
function stremioLink(ref) {
  return `stremio:///detail/tv/${encodeURIComponent(`basiccable:${ref}`)}/${encodeURIComponent(`basiccable:${ref}`)}`;
}

const KIND_LABELS = { series: 'Show', movie: 'Movie', wildcard: 'Wildcard', pool: 'Pool', catalog: 'Catalog', title: 'Title' };
const kindLabel = (spec) => (spec.kind === 'title' ? typeName(spec.options?.type) : KIND_LABELS[spec.kind] || spec.kind);
function typeName(type) {
  const known = { movie: 'Movie', series: 'Show', tv: 'TV', anime: 'Anime' };
  return known[type] || String(type || '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------- clock

function startClock() {
  const t = document.getElementById('clock-time');
  const d = document.getElementById('clock-date');
  const tick = () => {
    t.textContent = fmtTime(now(), { second: '2-digit' });
    d.textContent = `${fmtDay(now())} · ${state.tz || ''}`;
  };
  tick();
  setInterval(tick, 1000);
}

// ---------------------------------------------------------------- guide

async function viewGuide() {
  const wrap = h('div', {});
  $view.replaceChildren(h('h1', {}, 'Guide'), h('p', { class: 'sub' }, 'What is on right now, live. Click a program for details and the stream it would pick.'), wrap);
  let data;
  const load = async () => {
    const t = now();
    data = await api(`/api/guide?from=${t - 30 * MIN}&to=${t + 8 * 60 * MIN}`);
    state.offset = data.serverTime - Date.now();
    render();
  };
  const render = () => {
    if (!data.channels.length) {
      wrap.replaceChildren(h('div', { class: 'empty' }, 'No channels yet. ', h('a', { href: '#/channels/new' }, 'Create your first channel'), '.'));
      return;
    }
    wrap.replaceChildren(nowStrip(data), epgGrid(data));
  };
  await load();
  state.timers.push(setInterval(load, MIN));
}

/** The second line under a program's title: episode, "Movie", or what a generated channel shows. */
function subLabel(it) {
  if (!it) return '';
  if (it.type === 'utility' || it.type === 'live') return it.episode_title || 'Live';
  if (it.season != null) return `S${String(it.season).padStart(2, '0')}E${String(it.episode).padStart(2, '0')} · ${it.episode_title || ''}`;
  return 'Movie';
}

function nowStrip(data) {
  const strip = h('div', { class: 'now-strip' });
  for (const c of data.channels.filter((x) => x.enabled)) {
    const t = now();
    const cur = c.items.find((i) => i.start <= t && i.end > t);
    const next = c.items.find((i) => i.start >= (cur ? cur.end : t));
    const bar = h('i');
    const times = h('div', { class: 'times' });
    const card = h('div', { class: 'now-card', onclick: () => cur && showProgram(c, cur) },
      poster(cur?.poster),
      h('div', { class: 'body' },
        h('div', { class: 'ch' }, h('b', {}, c.number), c.name, c.live ? h('span', { class: 'badge live', title: c.live.stream?.label || c.live.message || '' }, c.live.state === 'playing' ? 'STREAMING' : c.live.state.toUpperCase()) : null),
        h('div', { class: 'title' }, cur ? cur.title : 'Off air'),
        h('div', { class: 'ep' }, subLabel(cur)),
        h('div', { class: 'progress' }, bar), times,
        h('div', { class: 'next' }, next ? `Next ${fmtTime(next.start)} · ${next.label}` : '')));
    const tick = () => {
      if (!cur) return;
      const n = now();
      bar.style.width = `${Math.min(100, ((n - cur.start) / (cur.end - cur.start)) * 100)}%`;
      times.replaceChildren(h('span', {}, `${dur(n - cur.start)} in`), h('span', {}, `${dur(cur.end - n)} left`));
    };
    every(1000, tick);
    strip.append(card);
  }
  return strip;
}

function epgGrid(data) {
  const px = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--px-per-min')) || 6;
  const from = data.from, to = data.to;
  const width = ((to - from) / MIN) * px;
  const x = (ms) => ((ms - from) / MIN) * px;

  const ticks = h('div', { class: 'epg-ticks', style: { width: `${width}px` } });
  const first = Math.ceil(from / (30 * MIN)) * 30 * MIN;
  for (let t = first; t < to; t += 30 * MIN) ticks.append(h('span', { style: { left: `${x(t)}px` } }, fmtTime(t)));

  const rows = data.channels.map((c) => {
    const track = h('div', { class: 'epg-track', style: { width: `${width}px` } });
    for (const it of c.items) {
      const left = Math.max(0, x(it.start));
      const right = Math.min(width, x(it.end));
      if (right <= left) continue;
      const t = now();
      const cls = ['prog', it.origin === 'slot' && 'slot', it.end <= t && 'past', it.start <= t && it.end > t && 'on'].filter(Boolean).join(' ');
      track.append(h('div', {
        class: cls, style: { left: `${left}px`, width: `${right - left - 3}px` }, title: `${fmtTime(it.start)}–${fmtTime(it.end)} ${it.label}`,
        onclick: () => showProgram(c, it),
      }, h('b', {}, it.title), h('small', {}, `${fmtTime(it.start)} · ${subLabel(it)}${it.truncated ? ' · cut short' : ''}`)));
    }
    return h('div', { class: 'epg-row' },
      h('div', { class: 'epg-chan', onclick: () => { location.hash = `#/channels/${c.id}`; } },
        h('span', { class: 'num' }, c.number),
        h('div', { style: { minWidth: 0 } }, h('div', { class: 'nm' }, c.name), h('small', {}, `${c.items.some((i) => i.type === 'live') ? 'Live TV' : `${c.resolution}p`}${c.enabled ? '' : ' · disabled'}`))),
      track);
  });

  const line = h('div', { class: 'now-line' });
  const inner = h('div', { class: 'epg-inner', style: { width: `calc(var(--chan-col) + ${width}px)` } },
    h('div', { class: 'epg-head' }, h('div', { class: 'corner' }, fmtDay(now())), ticks), ...rows, line);
  const scroll = h('div', { class: 'epg-scroll' }, inner);
  every(1000, () => {
    const chanCol = rows[0]?.firstChild.offsetWidth || 190;
    line.style.left = `${chanCol + x(now())}px`;
  });
  requestAnimationFrame(() => { scroll.scrollLeft = Math.max(0, x(now()) - 60); });
  return h('div', { class: 'epg' }, scroll);
}

async function showProgram(channel, it) {
  const candBox = h('div', {});
  const t = now();
  const live = it.start <= t && it.end > t;
  openModal(
    h('div', { class: 'prog-detail' },
      it.poster ? h('img', { src: it.poster, alt: '' }) : null,
      h('div', { style: { flex: 1, minWidth: 0 } },
        h('div', { class: 'muted' }, `Channel ${channel.number} · ${channel.name}`),
        h('h2', { style: { margin: '4px 0' } }, it.label),
        h('div', { class: 'row muted' }, `${fmtDay(it.start)} · ${fmtTime(it.start)}–${fmtTime(it.end)}`,
          h('span', { class: 'badge' }, it.type === 'live' ? 'live TV' : it.origin === 'slot' ? 'time slot' : 'auto-fill'),
          it.truncated ? h('span', { class: 'badge warn' }, 'cut short') : null,
          live ? h('span', { class: 'badge live' }, `LIVE · ${dur(t - it.start)} in`) : null),
        h('p', {}, it.description || ''),
        h('div', { class: 'row' },
          h('a', { class: 'btn primary', href: stremioLink(channel.ref || channel.id) }, 'Open in Stremio'),
          it.type === 'live' ? null : h('button', { class: 'btn', onclick: (e) => busy(e.currentTarget, () => loadCandidates(channel, it, candBox, true)) }, 'Which stream would play?'),
          h('button', { class: 'btn ghost', onclick: closeModal }, 'Close')))),
    candBox);
}

async function loadCandidates(channel, it, box, fresh) {
  const d = await api(`/api/channels/${channel.id}/streams?item=${it.id}${fresh ? '&fresh=1' : ''}`);
  if (d.error) return box.replaceChildren(h('p', { class: 'muted' }, d.error));
  if (!d.candidates.length) return box.replaceChildren(h('p', { class: 'muted' }, 'No cached debrid streams were found for this item. It will show a "couldn\'t play" slate.'));
  box.replaceChildren(
    h('h3', { style: { marginTop: '16px' } }, `Ranked streams (target ${d.target}p, then ${d.fallback === 'higher' ? 'higher' : 'lower'} first)`),
    h('table', { class: 'cands' }, d.candidates.map((c, i) => h('tr', { class: i === 0 ? 'pick' : '' },
      h('td', {}, i === 0 ? '▶' : i + 1),
      h('td', {}, c.resolution ? `${c.resolution}p` : '?'),
      h('td', {}, c.cached ? h('span', { class: 'badge ok' }, 'cached') : '', c.preferred ? h('span', { class: 'badge ok', style: { marginLeft: '4px' } }, 'preferred') : ''),
      h('td', {}, c.label)))));
}

// ---------------------------------------------------------------- channels

async function viewChannels(id) {
  const [channels, access] = await Promise.all([api('/api/channels'), api('/api/access').catch(() => ({ hasPin: false, profiles: [] }))]);
  state.access = access;
  if (!id && channels.length) id = String(channels[0].id);
  const list = h('div', { class: 'chan-list' },
    channels.map((c) => h('a', { class: `chan-item${String(c.id) === id ? ' active' : ''}`, href: `#/channels/${c.id}` },
      h('span', { class: 'num' }, c.number), h('span', {}, c.name), c.options?.access?.restricted ? h('span', { class: 'badge warn', title: 'Restricted channel' }, '🔒') : null,
      c.enabled ? null : h('span', { class: 'badge' }, 'off'))),
    h('a', { class: `chan-item${id === 'new' ? ' active' : ''}`, href: '#/channels/new' }, h('span', { class: 'num' }, '+'), 'New channel'));
  const editor = h('div', {});
  $view.replaceChildren(h('h1', {}, 'Channels'), h('p', { class: 'sub' }, 'Each channel has an auto-fill pool (plays whenever no slot is active) and optional weekly time slots.'),
    h('div', { class: 'split' }, list, editor));
  if (!id || id === 'new') return editor.append(channelForm(null));
  const ch = channels.find((c) => String(c.id) === id);
  if (!ch) return editor.append(h('div', { class: 'empty' }, 'Channel not found.'));
  if (ch.options?.live) return editor.append(liveChannelForm(ch), dangerPanel(ch));
  if (ch.options?.utility) {
    editor.append(channelForm(ch),
      h('div', { class: 'panel' }, h('h2', {}, 'Generated channel'),
        h('p', { class: 'hint' }, 'This channel is drawn live by Basic Cable, so it has no pool, time slots or commercial breaks. ',
          `Its settings (${{ news: 'sources and feeds', sports: 'state, teams, more sports, over-the-air channels' }[ch.options.utility.kind] || 'place, forecast length, units'}) are on the `, h('a', { href: '#/utilities' }, 'Utilities'), ' page.')),
      dangerPanel(ch));
    return;
  }
  editor.append(channelForm(ch), poolPanel(ch), slotsPanel(ch), breaksPanel(ch), historyPanel(ch), dangerPanel(ch));
}

/** A channel from a playlist: only what applies to a live stream. */
function liveChannelForm(ch) {
  const o = ch.options;
  const f = {
    name: h('input', { type: 'text', value: ch.name }),
    number: h('input', { type: 'number', min: 1, value: ch.number }),
    logo: h('input', { type: 'text', value: ch.logo, placeholder: 'optional image URL, or /logos/file.png' }),
    resolution: h('select', {}, (state.info?.resolutions || [2160, 1440, 1080, 720, 576, 480]).map((r) => h('option', { value: r, selected: r === ch.resolution }, r === 2160 ? '2160p (4K)' : `${r}p`))),
    audioLanguage: h('input', { type: 'text', value: o.audioLanguage || 'eng', maxlength: 3 }),
    enabled: h('input', { type: 'checkbox', checked: !!ch.enabled }),
  };
  const accessBox = accessFields({ restricted: false, pin: true, profiles: [], ...(o.access || {}) });
  const save = (btn) => busy(btn, async () => {
    await api(`/api/channels/${ch.id}`, { method: 'PUT', body: {
      name: f.name.value, number: Number(f.number.value), logo: f.logo.value, resolution: Number(f.resolution.value), enabled: f.enabled.checked,
      options: { ...o, audioLanguage: f.audioLanguage.value, access: accessBox.value() },
    } });
    toast('Channel saved');
    route();
  });
  const field = (label, el, hint) => h('label', { class: 'field' }, label, el, hint ? h('span', { class: 'hint' }, hint) : null);
  return h('div', { class: 'panel' },
    h('img', { class: 'chan-art', src: ch.art, alt: `${ch.name} channel art` }),
    h('h2', {}, `${ch.number} · ${ch.name}`),
    h('p', { class: 'hint', style: { marginBottom: '12px' } }, 'Live TV from one of your ', h('a', { href: `#/playlists/${o.live.playlist}` }, 'playlists'), ', so it has no pool, time slots or commercial breaks.'),
    h('div', { class: 'grid-form' },
      field('Name', f.name), field('Channel number', f.number), field('Logo', f.logo),
      field('Largest resolution', f.resolution, 'For streams that come in several sizes'),
      field('Audio language', f.audioLanguage, 'ISO 639-2, e.g. eng, spa, jpn')),
    accessBox.el,
    h('div', { class: 'row', style: { marginTop: '14px' } }, h('label', { class: 'check' }, f.enabled, 'Enabled'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, 'Save')));
}

function channelForm(ch) {
  const c = ch || { name: '', number: '', logo: '', resolution: state.info?.defaultResolution || 1080, fallback: 'lower', fill_mode: 'shuffle', round_minutes: 5, enabled: 1, options: {} };
  const o = { avoidDolbyVision: true, audio: 'aac', audioLanguage: 'eng', excludeKeywords: [], subtitles: 'auto', noRepeatDays: 3, ...c.options };
  const f = {
    name: h('input', { type: 'text', value: c.name, placeholder: 'e.g. Sitcoms' }),
    number: h('input', { type: 'number', min: 1, value: c.number, placeholder: 'auto' }),
    logo: h('input', { type: 'text', value: c.logo, placeholder: 'optional image URL, or /logos/file.png' }),
    resolution: h('select', {}, (state.info?.resolutions || [2160, 1440, 1080, 720, 576, 480]).map((r) => h('option', { value: r, selected: r === c.resolution }, r === 2160 ? '2160p (4K)' : `${r}p`))),
    fallback: h('select', {}, h('option', { value: 'lower', selected: c.fallback !== 'higher' }, 'Next lower resolution first'), h('option', { value: 'higher', selected: c.fallback === 'higher' }, 'Next higher resolution first')),
    fill_mode: h('select', {},
      h('option', { value: 'shuffle', selected: c.fill_mode === 'shuffle' }, 'Shuffle shows, episodes in order'),
      h('option', { value: 'sequential', selected: c.fill_mode === 'sequential' }, 'Rotate shows in order, episodes in order'),
      h('option', { value: 'random', selected: c.fill_mode === 'random' }, 'Random episodes')),
    round_minutes: h('select', {}, [0, 1, 5, 10, 15, 30].map((m) => h('option', { value: m, selected: m === c.round_minutes }, m ? `Round up to ${m} min` : 'Exact runtime'))),
    audioLanguage: h('input', { type: 'text', value: o.audioLanguage, maxlength: 3, placeholder: 'eng' }),
    audio: h('select', {}, h('option', { value: 'aac', selected: o.audio !== 'copy' }, 'Convert to stereo AAC (most compatible)'), h('option', { value: 'copy', selected: o.audio === 'copy' }, 'Pass through original audio')),
    subtitles: h('select', {},
      h('option', { value: 'auto', selected: o.subtitles === 'auto' }, 'Selectable track, or burned in for image subs'),
      h('option', { value: 'soft', selected: o.subtitles === 'soft' }, 'Selectable track only (never re-encode)'),
      h('option', { value: 'off', selected: o.subtitles === 'off' }, 'Off')),
    excludeKeywords: h('input', { type: 'text', value: (o.excludeKeywords || []).join(', '), placeholder: 'e.g. HEVC, x265, REMUX' }),
    avoidDolbyVision: h('input', { type: 'checkbox', checked: o.avoidDolbyVision !== false }),
    includeSpecials: h('input', { type: 'checkbox', checked: !!o.includeSpecials }),
    keepPartsTogether: h('input', { type: 'checkbox', checked: !!o.keepPartsTogether }),
    preferHdr: h('input', { type: 'checkbox', checked: !!o.preferHdr }),
    preferHdr10: h('input', { type: 'checkbox', checked: !!o.preferHdr10 }),
    upNextOverlay: h('input', { type: 'checkbox', checked: !!o.upNextOverlay }),
    screenFit: h('select', {},
      h('option', { value: 'original', selected: o.screenFit !== '4:3' }, 'As the file is'),
      h('option', { value: '4:3', selected: o.screenFit === '4:3' }, 'Fix stretched 4:3 shows')),
    noRepeatDays: h('input', { type: 'number', min: 0, max: 60, step: 0.5, value: o.noRepeatDays ?? 3 }),
    enabled: h('input', { type: 'checkbox', checked: !!c.enabled }),
  };
  const acc = { restricted: false, pin: true, profiles: [], ...(o.access || {}) };
  const accessBox = accessFields(acc);
  const save = async (btn) => busy(btn, async () => {
    const body = {
      name: f.name.value, logo: f.logo.value, resolution: Number(f.resolution.value), fallback: f.fallback.value,
      fill_mode: f.fill_mode.value, round_minutes: Number(f.round_minutes.value), enabled: f.enabled.checked,
      options: {
        audioLanguage: f.audioLanguage.value, audio: f.audio.value, subtitles: f.subtitles.value, excludeKeywords: f.excludeKeywords.value,
        avoidDolbyVision: f.avoidDolbyVision.checked, includeSpecials: f.includeSpecials.checked, keepPartsTogether: f.keepPartsTogether.checked,
        preferHdr: f.preferHdr.checked, preferHdr10: f.preferHdr10.checked, upNextOverlay: f.upNextOverlay.checked, screenFit: f.screenFit.value, noRepeatDays: f.noRepeatDays.value,
        commercialsPerBreak: o.commercialsPerBreak || 0, commercialBundles: o.commercialBundles || [],
        access: accessBox.value(),
      },
    };
    if (f.number.value) body.number = Number(f.number.value);
    const saved = ch ? await api(`/api/channels/${ch.id}`, { method: 'PUT', body }) : await api('/api/channels', { method: 'POST', body });
    toast(ch ? 'Channel saved' : 'Channel created — now add some shows');
    if (ch) route(); else location.hash = `#/channels/${saved.id}`;
  });
  const field = (label, el, hint) => h('label', { class: 'field' }, label, el, hint ? h('span', { class: 'hint' }, hint) : null);
  return h('div', { class: 'panel' },
    ch?.art ? h('img', { class: 'chan-art', src: ch.art, alt: `${c.name} channel art` }) : null,
    h('h2', {}, ch ? `${c.number} · ${c.name}` : 'New channel'),
    h('div', { class: 'grid-form' },
      field('Name', f.name), field('Channel number', f.number), field('Logo', f.logo),
      field('Target resolution', f.resolution, 'The picker matches this first'),
      field('If the target isn\'t available', f.fallback),
      field('Auto-fill order', f.fill_mode),
      field('Slot length', f.round_minutes, 'Padding absorbs runtime differences'),
      field('Audio language', f.audioLanguage, 'ISO 639-2, e.g. eng, spa, jpn'),
      field('Audio', f.audio),
      field('English subtitles', f.subtitles, 'Prefers an SDH track; image subs (Blu-ray PGS) need re-encoding to show'),
      field('Screen fitting', f.screenFit, 'For channels where every show is 4:3. Files stretched to widescreen get their real shape back; the rest stay as they are'),
      field('Skip streams containing', f.excludeKeywords, 'Comma separated'),
      field('Don\'t repeat within (days)', f.noRepeatDays, 'Anything that aired waits this long before airing again. 0 = no limit')),
    h('div', { class: 'row', style: { marginTop: '14px' } },
      h('label', { class: 'check' }, f.enabled, 'Enabled'),
      h('label', { class: 'check' }, f.avoidDolbyVision, 'Avoid Dolby Vision-only releases'),
      h('label', { class: 'check' }, f.includeSpecials, 'Include specials (season 0)'),
      h('label', { class: 'check', title: 'Episodes titled "(1)", "(2)"… (or "Part 1", "Part 2") air back to back and in order, even with random or shuffled episodes' }, f.keepPartsTogether, 'Keep two-part episodes together'),
      h('label', { class: 'check', title: 'Among releases at the chosen resolution, pick HDR (HDR10, HDR10+, HLG) over SDR' }, f.preferHdr, 'Prefer HDR'),
      h('label', { class: 'check', title: 'Among releases at the chosen resolution, pick HDR10 / HDR10+ first' }, f.preferHdr10, 'Prefer HDR10'),
      h('label', { class: 'check', title: 'In the last minute of each program, a box in the corner shows what is on next and after that. That minute is re-encoded (some CPU, and a brief hand-over some players notice); skipped for HDR programs' }, f.upNextOverlay, 'Show "Up next" in the last minute'),
      h('span', { class: 'spacer' })),
    accessBox.el,
    h('div', { class: 'row', style: { marginTop: '14px' } }, h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, ch ? 'Save' : 'Create channel')));
}

/** The "Restricted channel" part of the channel form: PIN and/or Nuvio profiles. */
function accessFields(acc) {
  const restricted = h('input', { type: 'checkbox', checked: !!acc.restricted });
  const pin = h('input', { type: 'checkbox', checked: acc.pin !== false });
  const profiles = (state.access?.profiles || []).map((p) => ({ p, box: h('input', { type: 'checkbox', checked: (acc.profiles || []).includes(p.index) }) }));
  const details = h('div', { class: 'access-details' },
    h('label', { class: 'check' }, pin, 'Unlocks with the PIN'),
    state.access?.hasPin ? null : h('span', { class: 'hint' }, 'No PIN set yet: set one under ', h('a', { href: '#/settings' }, 'Settings → Restricted channels'), '.'),
    profiles.length
      ? h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Always visible to these Nuvio profiles:'),
        profiles.map(({ p, box }) => h('label', { class: 'check' }, box, p.name)))
      : h('span', { class: 'hint' }, 'Connect your Nuvio server in Settings to also allow specific profiles.'),
    h('p', { class: 'hint' }, 'Restricted channels are hidden from the plain addon and playlist. A listed profile sees them through its own addon URL (on the Connect page). Anyone else searches the PIN in Stremio\'s "Basic Cable · Restricted" catalog, or adds ?pin= to the playlist URL. Only restricted channels can use addons marked "restricted".'));
  const sync = () => { details.hidden = !restricted.checked; };
  restricted.addEventListener('change', sync);
  sync();
  return {
    el: h('div', { class: 'access-box' }, h('label', { class: 'check' }, restricted, h('b', {}, 'Restricted channel')), details),
    value: () => ({ restricted: restricted.checked, pin: pin.checked, profiles: profiles.filter((x) => x.box.checked).map((x) => x.p.index) }),
  };
}

// --- title search (used for the pool and for slots)
function titlePicker(onPick, { allowWildcard = true, pickLabel = 'Add' } = {}) {
  let mode = 'search';
  let type = 'all';
  const input = h('input', { type: 'text', placeholder: 'Search shows and movies…', style: { flex: 1, minWidth: '200px' } });
  const typeSel = h('select', {}, h('option', { value: 'all' }, 'Shows & movies'), h('option', { value: 'series' }, 'Shows'), h('option', { value: 'movie' }, 'Movies'));
  const out = h('div', {});
  const go = h('button', { class: 'btn' }, 'Search');
  const modeSeg = h('div', { class: 'seg' });
  const setMode = (m) => {
    mode = m;
    modeSeg.replaceChildren(
      h('button', { class: m === 'search' ? 'on' : '', onclick: () => setMode('search') }, 'Search'),
      allowWildcard ? h('button', { class: m === 'wildcard' ? 'on' : '', onclick: () => setMode('wildcard') }, 'Wildcard') : null);
    input.placeholder = m === 'search' ? 'Search shows and movies…' : 'Pattern, e.g. Star Trek*  or  *Batman*';
    go.textContent = m === 'search' ? 'Search' : 'Preview matches';
    out.replaceChildren(m === 'wildcard' ? h('p', { class: 'hint' }, '* matches anything, ? matches one character. New titles that match are picked up automatically each day.') : '');
  };
  setMode('search');
  const run = () => busy(go, async () => {
    const q = input.value.trim();
    if (!q) return;
    type = typeSel.value;
    if (mode === 'search') {
      const { results } = await api(`/api/search?q=${encodeURIComponent(q)}&type=${type}`);
      out.replaceChildren(results.length ? h('div', { class: 'results' }, results.map((r) => h('div', { class: 'result' },
        poster(r.poster),
        h('div', { class: 'body' },
          h('div', { class: 'name' }, r.name),
          h('div', { class: 'muted', style: { fontSize: '12px' } }, `${typeName(r.type)}${r.releaseInfo ? ` · ${r.releaseInfo}` : ''}`),
          h('button', { class: 'btn small', onclick: (e) => busy(e.currentTarget, () => onPick({ kind: r.type, ref: r.id, name: r.name, poster: r.poster })) }, pickLabel))))) : h('p', { class: 'muted' }, 'Nothing found.'));
    } else {
      const types = type === 'all' ? 'series,movie' : type;
      const { results } = await api(`/api/wildcard?pattern=${encodeURIComponent(q)}&types=${types}`);
      out.replaceChildren(
        h('div', { class: 'row', style: { marginTop: '10px' } },
          h('b', {}, `${results.length} match${results.length === 1 ? '' : 'es'} for "${q}"`),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn primary small', disabled: !results.length, onclick: (e) => busy(e.currentTarget, () => onPick({ kind: 'wildcard', ref: q, name: q, options: { types: types.split(',') } })) }, `${pickLabel} wildcard`)),
        h('div', { class: 'results' }, results.map((r) => h('div', { class: 'result' }, poster(r.poster),
          h('div', { class: 'body' }, h('div', { class: 'name' }, r.name), h('div', { class: 'muted', style: { fontSize: '12px' } }, r.releaseInfo || ''))))));
    }
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  go.addEventListener('click', run);
  return h('div', {}, h('div', { class: 'row' }, modeSeg, input, typeSel, go), out);
}

function sourceCard(ch, s) {
  const remove = (btn) => busy(btn, async () => { await api(`/api/channels/${ch.id}/sources/${s.id}`, { method: 'DELETE' }); toast(`Removed ${s.name}`); route(); });
  let extra = null;
  if (s.kind === 'catalog') extra = catalogMatches(ch, s);
  if (s.kind === 'wildcard') {
    const excluded = new Set(s.options.excluded || []);
    const resolved = s.options.resolved || [];
    extra = h('div', {},
      h('div', { class: 'muted', style: { fontSize: '12px' } }, `${resolved.length - resolved.filter((r) => excluded.has(r.id)).length} of ${resolved.length} titles active · ${(s.options.types || ['series']).join(' & ')}`),
      h('div', { class: 'matches' }, resolved.map((r) => h('label', { class: 'check' },
        h('input', {
          type: 'checkbox', checked: !excluded.has(r.id),
          onchange: async (e) => {
            if (e.target.checked) excluded.delete(r.id); else excluded.add(r.id);
            try { await api(`/api/channels/${ch.id}/sources/${s.id}`, { method: 'PUT', body: { excluded: [...excluded] } }); toast('Schedule updated'); } catch (err) { toast(err.message, true); }
          },
        }), r.name))),
      h('button', { class: 'btn small ghost', style: { marginTop: '4px' }, onclick: (e) => busy(e.currentTarget, async () => { await api(`/api/channels/${ch.id}/sources/${s.id}`, { method: 'PUT', body: { refresh: true } }); route(); }) }, 'Re-scan matches'));
  }
  return h('div', { class: 'source' },
    s.kind === 'wildcard' ? h('div', { class: 'ph' }, '*') : s.kind === 'catalog' ? h('div', { class: 'ph' }, '☰') : poster(s.poster),
    h('div', { class: 'body' },
      h('div', { class: 'row', style: { flexWrap: 'nowrap' } }, h('div', { class: 'name', style: { flex: 1 }, title: s.name }, s.name), h('span', { class: 'badge' }, kindLabel(s))),
      extra,
      h('button', { class: 'btn small danger ghost', onclick: (e) => remove(e.currentTarget) }, 'Remove')));
}

/** A catalog source's current titles, each one untickable, plus how many to take and a re-scan. */
function catalogMatches(ch, s) {
  const excluded = new Set(s.options.excluded || []);
  const resolved = s.options.resolved || [];
  const put = (body) => api(`/api/channels/${ch.id}/sources/${s.id}`, { method: 'PUT', body });
  const limit = h('select', { onchange: (e) => busy(null, async () => { await put({ limit: Number(e.target.value) }); toast('Catalog re-scanned'); route(); }) },
    [25, 50, 100, 200, 500].map((n) => h('option', { value: n, selected: n === (s.options.limit || 100) }, `Top ${n}`)));
  return h('div', {},
    h('div', { class: 'muted', style: { fontSize: '12px' } }, `${resolved.length - resolved.filter((r) => excluded.has(r.id)).length} of ${resolved.length} titles active · refreshed daily`),
    h('div', { class: 'matches' }, resolved.map((r) => h('label', { class: 'check' },
      h('input', {
        type: 'checkbox', checked: !excluded.has(r.id),
        onchange: async (e) => {
          if (e.target.checked) excluded.delete(r.id); else excluded.add(r.id);
          try { await put({ excluded: [...excluded] }); toast('Schedule updated'); } catch (err) { toast(err.message, true); }
        },
      }), r.name))),
    h('div', { class: 'row', style: { marginTop: '4px' } }, limit,
      h('button', { class: 'btn small ghost', onclick: (e) => busy(e.currentTarget, async () => { await put({ refresh: true }); route(); }) }, 'Re-scan')));
}

/**
 * Browse the addons' catalogs: pick a content type (Movies, Series, Anime...), a catalog (Popular, Top...),
 * and its filters (genre...). Add single titles, or the whole catalog as a source that refreshes daily.
 */
function catalogBrowser(ch, onPick, { pickLabel = 'Add', allowCatalog = true } = {}) {
  const wrap = h('div', {}, h('p', { class: 'muted' }, 'Loading catalogs…'));
  const query = ch ? `?channel=${ch.id}` : '';
  api(`/api/browse${query}`).then(({ types }) => {
    if (!types.length) {
      wrap.replaceChildren(h('div', { class: 'empty' }, 'No catalogs to browse. Connect Nuvio and mark addons as available under ', h('a', { href: '#/settings' }, 'Settings'), '.'));
      return;
    }
    let type = types[0];
    let cat = null;
    let skip = 0;
    const typeSeg = h('div', { class: 'seg', style: { flexWrap: 'wrap' } });
    const catSel = h('select', {});
    const filters = h('div', { class: 'row' });
    const grid = h('div', { class: 'results' });
    const more = h('button', { class: 'btn small', hidden: true }, 'Load more');
    const limit = h('select', {}, [25, 50, 100, 200, 500].map((n) => h('option', { value: n, selected: n === 100 }, `Top ${n}`)));
    const addAll = h('button', { class: 'btn primary small' }, `${pickLabel} whole catalog`);
    const extra = () => Object.fromEntries([...filters.querySelectorAll('select')].filter((x) => x.value).map((x) => [x.name, x.value]));
    const setType = (t) => {
      type = t;
      typeSeg.replaceChildren(...types.map((x) => h('button', { class: x === type ? 'on' : '', onclick: () => setType(x) }, `${x.label} (${x.catalogs.length})`)));
      catSel.replaceChildren(...type.catalogs.map((c, i) => h('option', { value: i }, `${c.name} · ${c.addonName}${c.restricted ? ' 🔒' : ''}`)));
      setCat(type.catalogs[0]);
    };
    const setCat = (c) => {
      cat = c;
      filters.replaceChildren(...cat.filters.filter((f) => f.options.length).map((f) => h('label', { class: 'field' }, f.name[0].toUpperCase() + f.name.slice(1),
        h('select', { name: f.name, onchange: () => load(true) }, f.required ? null : h('option', { value: '' }, 'All'), f.options.map((o) => h('option', { value: o }, o))))));
      load(true);
    };
    const load = (reset) => busy(reset ? null : more, async () => {
      if (reset) { skip = 0; grid.replaceChildren(h('p', { class: 'muted' }, 'Loading…')); }
      const qs = new URLSearchParams({ addon: cat.addon, type: type.type, catalog: cat.id, skip: String(skip) });
      if (ch) qs.set('channel', ch.id);
      for (const [k, v] of Object.entries(extra())) qs.set(`x.${k}`, v);
      const { items } = await api(`/api/browse/items?${qs}`);
      if (reset) grid.replaceChildren();
      skip += items.length;
      more.hidden = !items.length;
      if (reset && !items.length) grid.replaceChildren(h('p', { class: 'muted' }, 'This catalog is empty.'));
      grid.append(...items.map((r) => h('div', { class: 'result' }, poster(r.poster),
        h('div', { class: 'body' },
          h('div', { class: 'name' }, r.name),
          h('div', { class: 'muted', style: { fontSize: '12px' } }, `${typeName(r.type)}${r.releaseInfo ? ` · ${r.releaseInfo}` : ''}`),
          h('button', {
            class: 'btn small',
            onclick: (e) => busy(e.currentTarget, () => onPick(r.type === 'series' || r.type === 'movie'
              ? { kind: r.type, ref: r.id, name: r.name, poster: r.poster, options: { addon: cat.addon } }
              : { kind: 'title', ref: r.id, name: r.name, poster: r.poster, options: { addon: cat.addon, type: r.type } })),
          }, pickLabel)))));
    }).catch((e) => grid.replaceChildren(h('p', { class: 'muted' }, e.message)));
    catSel.addEventListener('change', () => setCat(type.catalogs[Number(catSel.value)]));
    more.addEventListener('click', () => load(false));
    addAll.addEventListener('click', () => busy(addAll, () => onPick({
      kind: 'catalog', options: { addon: cat.addon, type: type.type, catalog: cat.id, catalogName: cat.name, extra: extra(), limit: Number(limit.value) },
    })));
    setType(type);
    wrap.replaceChildren(
      typeSeg,
      h('div', { class: 'row', style: { marginTop: '10px', alignItems: 'flex-end' } },
        h('label', { class: 'field' }, 'Catalog', catSel), filters, h('span', { class: 'spacer' }),
        allowCatalog ? h('div', { class: 'row' }, limit, addAll) : null),
      allowCatalog ? h('p', { class: 'hint' }, 'A whole catalog keeps its top titles in the pool and picks up changes daily (e.g. what\'s popular now).') : null,
      grid, h('div', { class: 'row', style: { marginTop: '10px' } }, more));
  }).catch((e) => wrap.replaceChildren(h('div', { class: 'empty' }, e.message)));
  return wrap;
}

/** Search (Cinemeta), wildcard, or browse the addons' catalogs. */
function contentPicker(ch, onPick, opts = {}) {
  const body = h('div', {});
  const seg = h('div', { class: 'seg' });
  const set = (m) => {
    seg.replaceChildren(
      h('button', { class: m === 'search' ? 'on' : '', onclick: () => set('search') }, 'Search & wildcards'),
      h('button', { class: m === 'browse' ? 'on' : '', onclick: () => set('browse') }, 'Browse addons'));
    body.replaceChildren(m === 'search' ? titlePicker(onPick, opts) : catalogBrowser(ch, onPick, opts));
  };
  set('search');
  return h('div', {}, h('div', { class: 'row', style: { marginBottom: '10px' } }, seg), body);
}

function poolPanel(ch) {
  const add = async (spec) => {
    const created = await api(`/api/channels/${ch.id}/sources`, { method: 'POST', body: spec });
    toast(`Added ${created.name || spec.name}`);
    route();
  };
  return h('div', { class: 'panel' },
    h('h2', {}, 'Auto-fill pool'),
    h('p', { class: 'hint', style: { marginTop: '-6px', marginBottom: '12px' } }, 'Fills every hour that has no time slot. Shows play their episodes in order and remember where they left off.'),
    ch.sources.length ? h('div', { class: 'sources' }, ch.sources.map((s) => sourceCard(ch, s))) : h('div', { class: 'empty' }, 'The pool is empty. Search below to add shows, movies or a wildcard.'),
    h('div', { style: { marginTop: '16px' } }, contentPicker(ch, add)));
}

function slotsPanel(ch) {
  const daysCell = (days) => {
    const on = new Set(String(days).split(',').map(Number));
    return h('div', { class: 'days' }, DAY_NAMES.map((d, i) => h('span', { class: on.has(i + 1) ? 'on' : '' }, d[0])));
  };
  const endOf = (s) => {
    const [hh, mm] = s.start.split(':').map(Number);
    const total = hh * 60 + mm + s.minutes;
    return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}${total >= 1440 ? ' (+1)' : ''}`;
  };
  const del = (btn, s) => busy(btn, async () => { await api(`/api/channels/${ch.id}/slots/${s.id}`, { method: 'DELETE' }); toast('Slot removed'); route(); });
  return h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, 'Time slots'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', onclick: () => slotEditor(ch) }, 'Add slot')),
    h('p', { class: 'hint', style: { marginBottom: '12px' } }, `Weekly blocks that always air the same thing, like "Weeknights 8:00 PM: Modern Family". Times are in ${state.tz}.`),
    ch.slots.length ? h('table', { class: 'slots' },
      h('tr', {}, h('th', {}, 'Days'), h('th', {}, 'Time'), h('th', {}, 'Plays'), h('th', {}, 'Order'), h('th', {})),
      ch.slots.map((s) => h('tr', {},
        h('td', {}, daysCell(s.days)),
        h('td', {}, `${s.start}–${endOf(s)}`, h('div', { class: 'muted', style: { fontSize: '12px' } }, `${s.minutes} min`)),
        h('td', {}, s.content.name, ' ', h('span', { class: 'badge' }, kindLabel(s.content))),
        h('td', {}, s.content.kind === 'movie' ? '—' : s.play_order === 'random' ? 'Random' : 'In order'),
        h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
          h('button', { class: 'btn small ghost', onclick: () => slotEditor(ch, s) }, 'Edit'),
          h('button', { class: 'btn small ghost danger', onclick: (e) => del(e.currentTarget, s) }, 'Delete'))))) : h('div', { class: 'empty' }, 'No slots — the whole day is auto-filled from the pool.'));
}

function breaksPanel(ch) {
  const o = ch.options || {};
  const count = h('select', {}, [0, 1, 2, 3].map((n) => h('option', { value: n, selected: n === (o.commercialsPerBreak || 0) }, n ? `${n} commercial${n > 1 ? 's' : ''} per break` : 'Off')));
  const chosen = new Set(o.commercialBundles || []);
  const boxes = h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Loading bundles…'));
  const body = h('div', { class: 'grid-form' }, h('label', { class: 'field' }, 'Commercial breaks', count,
    h('span', { class: 'hint' }, 'Played between programs, in the room the guide leaves after each one.')));
  let bundles = [];
  api('/api/commercials').then((r) => {
    bundles = r.bundles;
    boxes.replaceChildren(...(bundles.length
      ? bundles.map((b) => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: b.name, checked: chosen.has(b.name) }),
        `${b.name} `, h('span', { class: 'muted' }, `(${b.ready} clip${b.ready === 1 ? '' : 's'})`)))
      : [h('span', { class: 'muted' }, 'No bundles yet. ', h('a', { href: '#/commercials' }, 'Add some commercials'), ' first.')]));
  }).catch((e) => boxes.replaceChildren(h('span', { class: 'muted' }, e.message)));
  const save = (btn) => busy(btn, async () => {
    const picked = [...boxes.querySelectorAll('input:checked')].map((i) => i.value);
    await api(`/api/channels/${ch.id}`, { method: 'PUT', body: { options: { ...o, commercialsPerBreak: Number(count.value), commercialBundles: picked } } });
    toast(Number(count.value) ? 'Commercial breaks saved' : 'Commercial breaks turned off');
    route();
  });
  return h('div', { class: 'panel' },
    h('h2', {}, 'Commercials'),
    body,
    h('div', { class: 'field', style: { marginTop: '12px' } }, 'Bundles', boxes,
      h('span', { class: 'hint' }, 'Leave all unticked to use every bundle. Manage clips on the Commercials page.')),
    h('div', { class: 'row', style: { marginTop: '12px' } }, h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, 'Save')));
}

function historyPanel(ch) {
  const body = h('div', { class: 'muted' }, 'Loading…');
  const days = h('select', {}, [1, 3, 7, 14, 30, 90].map((d) => h('option', { value: d, selected: d === 7 }, d === 1 ? 'Last 24 hours' : `Last ${d} days`)));
  const note = h('p', { class: 'hint', style: { marginBottom: '12px' } });
  const load = async () => {
    try {
      const r = await api(`/api/channels/${ch.id}/history?days=${days.value}`);
      const windowH = r.noRepeatDays * 24;
      note.textContent = r.noRepeatDays > 0 && r.contentHours > 0 && r.contentHours < windowH
        ? `This channel has about ${r.contentHours} h of programs, less than its ${r.noRepeatDays}-day no-repeat window, so they rerun about every ${r.contentHours} h (whatever aired longest ago comes back first). Add more to the pool, or lower the window, to change that.`
        : '';
      if (!r.items.length) return body.replaceChildren(h('div', { class: 'empty' }, 'Nothing has aired yet in this period.'));
      let day = '';
      const rows = [];
      for (const it of r.items) {
        const d = fmtDay(it.start);
        if (d !== day) { rows.push(h('tr', {}, h('th', { colspan: 2 }, d))); day = d; }
        rows.push(h('tr', {}, h('td', { class: 'muted', style: { whiteSpace: 'nowrap', width: '1%' } }, fmtTime(it.start)),
          h('td', {}, it.label, it.complete ? null : h('span', { class: 'badge', style: { marginLeft: '6px' }, title: 'Cut short, so it may air again' }, 'cut short'))));
      }
      body.replaceChildren(h('table', { class: 'slots' }, rows));
    } catch (e) {
      body.replaceChildren(h('div', { class: 'empty' }, e.message));
    }
  };
  days.addEventListener('change', load);
  load();
  const win = ch.options?.noRepeatDays ?? 3;
  return h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, 'Recently shown'), h('span', { class: 'spacer' }), days),
    h('p', { class: 'hint', style: { marginBottom: '12px' } }, win > 0
      ? `Episodes and movies don't air again for ${win} day${win === 1 ? '' : 's'} unless nothing else is left. Items cut short don't count.`
      : 'Repeats are allowed any time on this channel.'),
    note,
    body);
}

function slotEditor(ch, slot) {
  const s = slot || { days: '1,2,3,4,5', start: '20:00', minutes: 60, content: null, play_order: 'sequential' };
  const on = new Set(String(s.days).split(',').map(Number));
  const dayBoxes = DAY_NAMES.map((d, i) => h('input', { type: 'checkbox', checked: on.has(i + 1), value: i + 1 }));
  const setDays = (arr) => dayBoxes.forEach((b, i) => { b.checked = arr.includes(i + 1); });
  const start = h('input', { type: 'time', value: s.start, step: 300 });
  const minutes = h('input', { type: 'number', min: 5, max: 1440, step: 5, value: s.minutes, style: { width: '110px' } });
  const order = h('select', {}, h('option', { value: 'sequential', selected: s.play_order !== 'random' }, 'Episodes in order'), h('option', { value: 'random', selected: s.play_order === 'random' }, 'Random episodes'));
  let content = s.content;
  const chosen = h('div', { class: 'row' });
  const showChosen = () => chosen.replaceChildren(h('b', {}, 'Plays: '), content ? h('span', {}, content.name || 'Catalog', ' ', h('span', { class: 'badge' }, kindLabel(content))) : h('span', { class: 'muted' }, 'nothing picked yet'),
    h('button', { class: 'btn small', onclick: () => { content = { kind: 'pool', ref: '', name: 'Channel auto-fill pool' }; showChosen(); } }, 'Use the auto-fill pool'));
  showChosen();
  const picker = contentPicker(ch, async (spec) => { content = spec; showChosen(); toast(`Picked ${spec.name || 'the catalog'}`); }, { pickLabel: 'Pick' });
  const save = (btn) => busy(btn, async () => {
    const body = { days: dayBoxes.filter((b) => b.checked).map((b) => Number(b.value)), start: start.value, minutes: Number(minutes.value), content, play_order: order.value };
    if (slot) await api(`/api/channels/${ch.id}/slots/${slot.id}`, { method: 'PUT', body });
    else await api(`/api/channels/${ch.id}/slots`, { method: 'POST', body });
    closeModal();
    toast('Slot saved, guide rebuilt');
    route();
  });
  openModal(
    h('h2', {}, slot ? 'Edit time slot' : 'New time slot'),
    h('div', { class: 'day-picker' }, dayBoxes.map((b, i) => h('label', {}, b, h('span', {}, DAY_NAMES[i])))),
    h('div', { class: 'row', style: { margin: '8px 0 14px' } },
      h('button', { class: 'btn small ghost', onclick: () => setDays([1, 2, 3, 4, 5]) }, 'Weekdays'),
      h('button', { class: 'btn small ghost', onclick: () => setDays([6, 7]) }, 'Weekends'),
      h('button', { class: 'btn small ghost', onclick: () => setDays([1, 2, 3, 4, 5, 6, 7]) }, 'Every day')),
    h('div', { class: 'row', style: { marginBottom: '14px' } },
      h('label', { class: 'field' }, 'Starts at', start),
      h('label', { class: 'field' }, 'Length (minutes)', minutes),
      h('label', { class: 'field' }, 'Order', order)),
    chosen,
    h('div', { style: { margin: '12px 0' } }, picker),
    h('div', { class: 'row' }, h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, 'Save slot')));
}

function dangerPanel(ch) {
  return h('div', { class: 'panel row' },
    h('a', { class: 'btn', href: stremioLink(ch.ref || ch.id) }, 'Open in Stremio'),
    h('button', { class: 'btn', onclick: (e) => busy(e.currentTarget, async () => { await api(`/api/channels/${ch.id}/rebuild`, { method: 'POST' }); toast('Upcoming guide rebuilt'); }) }, 'Rebuild upcoming guide'),
    h('span', { class: 'spacer' }),
    h('button', {
      class: 'btn danger', onclick: (e) => {
        if (!confirm(`Delete channel ${ch.number} "${ch.name}"? Its schedule is removed too.`)) return;
        busy(e.currentTarget, async () => { await api(`/api/channels/${ch.id}`, { method: 'DELETE' }); toast('Channel deleted'); location.hash = '#/channels'; });
      },
    }, 'Delete channel'));
}

// ---------------------------------------------------------------- commercials

const mmss = (s) => { const t = Math.round(s); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const enc = encodeURIComponent;

async function viewCommercials() {
  const { bundles } = await api('/api/commercials');
  const newName = h('input', { type: 'text', placeholder: 'e.g. 2000s Kids, 90s Saturday Morning, Adult Swim Bumps', style: { flex: 1, minWidth: '220px' } });
  const create = (btn) => busy(btn, async () => {
    if (!newName.value.trim()) return toast('Give the bundle a name', true);
    await api('/api/commercials/bundles', { method: 'POST', body: { name: newName.value } });
    toast(`Created ${newName.value.trim()}`);
    route();
  });
  // Import a zip of clips as a bundle (named after the zip unless a name is typed). XHR, for upload progress.
  const zipInput = h('input', { type: 'file', accept: '.zip,application/zip', hidden: true });
  const zipStatus = h('span', { class: 'muted' });
  const importBtn = h('button', { class: 'btn', onclick: () => zipInput.click() }, 'Import bundle (.zip)');
  zipInput.addEventListener('change', () => {
    const file = zipInput.files[0];
    if (!file) return;
    const name = newName.value.trim() || file.name.replace(/\.zip$/i, '');
    importBtn.disabled = true;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/commercials/import?name=${enc(name)}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) zipStatus.textContent = `Uploading ${file.name}: ${Math.round((e.loaded / e.total) * 100)}%`; };
    xhr.upload.onload = () => { zipStatus.textContent = `Unpacking ${file.name}…`; };
    xhr.onloadend = () => {
      importBtn.disabled = false;
      zipInput.value = '';
      let r = {};
      try { r = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status !== 200) { zipStatus.textContent = ''; return toast(r.error || `Import failed (HTTP ${xhr.status})`, true); }
      const skipped = r.skipped || [];
      zipStatus.textContent = skipped.length ? `Skipped ${skipped.length}: ${skipped.slice(0, 5).map((s) => `${s.file} (${s.reason})`).join('; ')}${skipped.length > 5 ? '…' : ''}` : '';
      toast(`Imported ${r.added} clip${r.added === 1 ? '' : 's'} into ${r.bundle}; converting`);
      if (!skipped.length) route();
      else setTimeout(route, 8000);
    };
    xhr.send(file);
  });
  const scan = (btn) => busy(btn, async () => {
    const r = await api('/api/commercials/scan', { method: 'POST' });
    toast(`${r.added} new, ${r.removed} removed${r.pending ? `, converting ${r.pending}` : ''}`);
    route();
  });
  $view.replaceChildren(
    h('h1', {}, 'Commercials'),
    h('p', { class: 'sub' }, 'Short clips (old commercials, bumpers, promos) grouped into bundles. Channels with commercial breaks turned on play 1–3 of them between programs.'),
    h('div', { class: 'panel' },
      h('div', { class: 'row' }, newName, h('button', { class: 'btn primary', onclick: (e) => create(e.currentTarget) }, 'New bundle'),
        importBtn, zipInput,
        h('button', { class: 'btn', onclick: (e) => scan(e.currentTarget) }, 'Scan for new files')),
      zipStatus,
      h('p', { class: 'hint' }, 'Upload clips below, import a whole bundle from a .zip of clips (it takes the zip\'s name unless you type one above), ',
        'or copy them into the bundle folders under commercials/ in the data volume and press Scan. ',
        'Each clip is converted once (H.264, stereo AAC, levelled loudness) so it plays straight into the channel. Up to 5 minutes per clip.')),
    ...(bundles.length ? bundles.map(bundlePanel) : [h('div', { class: 'empty' }, 'No bundles yet. Create one above, then upload some clips.')]));
  if (bundles.some((b) => b.pending)) every(5000, async () => {
    const r = await api('/api/commercials').catch(() => null);
    if (r && !r.bundles.some((b) => b.pending)) route();
  });
}

function bundlePanel(b) {
  const list = h('div', { class: 'muted' }, 'Loading…');
  const preview = h('div', {});
  const files = h('input', { type: 'file', accept: 'video/*,.mkv,.ts,.mpg,.mpeg,.vob,.flv,.wmv', multiple: true, hidden: true });
  const status = h('span', { class: 'muted' });
  const upload = async (fileList) => {
    const all = [...fileList];
    for (let i = 0; i < all.length; i++) {
      status.textContent = `Uploading ${i + 1} of ${all.length}: ${all[i].name}…`;
      const res = await fetch(`/api/commercials/bundles/${enc(b.name)}/files/${enc(all[i].name)}`, { method: 'PUT', body: all[i] });
      if (!res.ok) toast(`${all[i].name}: ${(await res.json().catch(() => ({}))).error || `HTTP ${res.status}`}`, true);
    }
    status.textContent = '';
    toast(`Uploaded ${all.length} file${all.length === 1 ? '' : 's'}; converting`);
    route();
  };
  files.addEventListener('change', () => files.files.length && upload(files.files));
  const drop = h('div', { class: 'dropzone', onclick: () => files.click() }, 'Drop video files here, or click to choose', files);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files.length) upload(e.dataTransfer.files); });
  const rename = (btn) => {
    const name = prompt('Rename bundle', b.name);
    if (!name || name === b.name) return;
    busy(btn, async () => { await api(`/api/commercials/bundles/${enc(b.name)}`, { method: 'PUT', body: { name } }); toast('Renamed'); route(); });
  };
  const remove = (btn) => {
    if (!confirm(`Delete the bundle "${b.name}" and its ${b.clips} clip${b.clips === 1 ? '' : 's'}? The files are deleted too.`)) return;
    busy(btn, async () => { await api(`/api/commercials/bundles/${enc(b.name)}`, { method: 'DELETE' }); toast('Bundle deleted'); route(); });
  };
  api(`/api/commercials/bundles/${enc(b.name)}`).then(({ clips }) => {
    if (!clips.length) return list.replaceChildren(h('div', { class: 'empty' }, 'No clips yet.'));
    list.replaceChildren(h('table', { class: 'slots' }, clips.map((c) => h('tr', {},
      h('td', {}, c.file),
      h('td', { class: 'muted', style: { whiteSpace: 'nowrap' } }, c.duration ? mmss(c.duration) : ''),
      h('td', {}, c.status === 'ready' ? h('span', { class: 'badge ok' }, 'ready')
        : c.status === 'pending' ? h('span', { class: 'badge warn' }, 'converting')
          : h('span', { class: 'badge warn', title: c.error }, `failed: ${c.error}`)),
      h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
        c.status === 'ready' ? h('button', { class: 'btn small ghost', onclick: () => preview.replaceChildren(
          h('video', { src: `/api/commercials/clips/${c.id}/video`, controls: true, autoplay: true, class: 'ad-preview' })) }, 'Preview') : null,
        h('button', { class: 'btn small ghost danger', onclick: (e) => busy(e.currentTarget, async () => {
          await api(`/api/commercials/clips/${c.id}`, { method: 'DELETE' }); toast('Clip deleted'); route();
        }) }, 'Delete'))))));
  }).catch((e) => list.replaceChildren(h('div', { class: 'empty' }, e.message)));
  return h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, b.name),
      h('span', { class: 'muted' }, `${b.ready} clip${b.ready === 1 ? '' : 's'} · ${mmss(b.seconds)}${b.pending ? ` · converting ${b.pending}` : ''}${b.failed ? ` · ${b.failed} failed` : ''}`),
      h('span', { class: 'spacer' }),
      h('a', { class: 'btn small ghost', href: `/api/commercials/bundles/${enc(b.name)}/export`, download: `${b.name}.zip` }, 'Export .zip'),
      h('button', { class: 'btn small ghost', onclick: (e) => rename(e.currentTarget) }, 'Rename'),
      h('button', { class: 'btn small ghost danger', onclick: (e) => remove(e.currentTarget) }, 'Delete')),
    h('div', { style: { margin: '12px 0' } }, drop, status),
    preview, list);
}

// ---------------------------------------------------------------- utilities

async function viewUtilities() {
  const { utilities } = await api('/api/utilities');
  $view.replaceChildren(
    h('h1', {}, 'Utilities'),
    h('p', { class: 'sub' }, 'Channels Basic Cable generates itself: no files, no stream addons. Turn one on, pick its settings, and it appears in the guide and in Stremio like any other channel.'),
    ...utilities.map(utilityPanel));
  if (utilities.some((u) => u.enabled && u.music && u.music.pending)) every(5000, async () => {
    const r = await api('/api/utilities').catch(() => null);
    if (r && !r.utilities.some((u) => u.enabled && u.music && u.music.pending)) route();
  });
}

function utilityPanel(u) {
  const c = u.config || {};
  const field = (label, el, hint) => h('label', { class: 'field' }, label, el, hint ? h('span', { class: 'hint' }, hint) : null);
  const news = u.kind === 'news';
  const sports = u.kind === 'sports';
  const sp = sports ? sportsSettings(u) : null;
  const f = {
    enabled: h('input', { type: 'checkbox', checked: u.enabled }),
    number: h('input', { type: 'number', min: 1, value: u.channel?.number ?? '', placeholder: 'auto', style: { width: '110px' } }),
    name: h('input', { type: 'text', value: u.channel?.name || u.name, placeholder: u.name }),
    place: h('input', { type: 'text', value: c.place || '', placeholder: 'e.g. 55101, or GB SW1A, or a town' }),
    days: h('select', {}, [3, 4, 5, 6, 7].map((d) => h('option', { value: d, selected: d === Number(c.days || 5) }, `${d} days`))),
    units: h('select', {}, [['F', 'Fahrenheit (°F)'], ['C', 'Celsius (°C)'], ['K', 'Kelvin (K)']].map(([v, l]) => h('option', { value: v, selected: v === (c.units || 'F') }, l))),
    sources: Object.fromEntries(Object.entries(u.defaultSources || {}).map(([k]) => [k, h('input', { type: 'checkbox', checked: c.sources?.[k] !== false })])),
    feeds: h('textarea', { rows: 3, placeholder: 'One RSS or Atom feed URL per line, e.g. https://feeds.bbci.co.uk/news/world/rss.xml', style: { width: '100%' } }, (c.feeds || []).map((x) => x.url).join('\n')),
  };
  const resolved = c.resolved ? h('span', { class: 'hint' }, `Found: ${[c.resolved.name, c.resolved.region, c.resolved.country].filter(Boolean).join(', ')}`) : null;
  const save = (btn) => busy(btn, async () => {
    if (!f.enabled.checked) {
      if (u.enabled && !confirm(`Turn off the ${u.name} channel? It is removed from the guide and from Stremio (your settings are kept here until you save again).`)) { f.enabled.checked = true; return; }
      if (u.enabled) await api(`/api/utilities/${u.kind}`, { method: 'PUT', body: { enabled: false } });
      toast(`${u.name} channel is off`);
      return route();
    }
    const body = { enabled: true, number: f.number.value, name: f.name.value };
    if (news) {
      body.sources = Object.fromEntries(Object.entries(f.sources).map(([k, el]) => [k, el.checked]));
      body.feeds = f.feeds.value.split('\n').map((s) => s.trim()).filter(Boolean);
    } else if (sports) Object.assign(body, sp.body());
    else Object.assign(body, { place: f.place.value, days: Number(f.days.value), units: f.units.value });
    const r = await api(`/api/utilities/${u.kind}`, { method: 'PUT', body });
    if (r.rejected?.length) {
      // Feeds that are not RSS or Atom are dropped on save and said so, as asked.
      alert(`Saved, but ${r.rejected.length === 1 ? 'this feed was' : 'these feeds were'} removed:\n\n${r.rejected.map((x) => `${x.url}\n   ${x.reason}`).join('\n\n')}`);
    }
    toast(u.enabled ? `${u.name} channel updated` : `${u.name} is now channel ${r.channel.number}`);
    route();
  });
  const sourceStatus = (key) => {
    const s = (u.sources || []).find((x) => x.key === key);
    return !s || !s.checked ? '' : s.error ? ` · not answering: ${s.error}` : ` · ${s.count} headline${s.count === 1 ? '' : 's'}`;
  };
  const settings = sports
    ? [...sp.fields, field('Channel number', f.number, 'Leave empty to take the next free number'), field('Channel name', f.name)]
    : news
    ? [h('div', { class: 'field' }, 'Sources',
        ...Object.entries(u.defaultSources || {}).map(([k, d]) => h('label', { class: 'check' }, f.sources[k], `${d.name}${sourceStatus(k)}`)),
        h('span', { class: 'hint' }, 'AP no longer publishes a feed of its own, so its headlines come through Google News, limited to apnews.com.')),
      h('label', { class: 'field' }, 'Your own feeds', f.feeds,
        h('span', { class: 'hint' }, 'Each URL is fetched when you save; one that is not an RSS or Atom feed is removed and you are told.'),
        ...(c.feeds || []).map((x) => h('span', { class: 'hint' }, `${x.title || x.url}${sourceStatus(x.url)}`))),
      field('Channel number', f.number, 'Leave empty to take the next free number'),
      field('Channel name', f.name)]
    : [field('Zip or postal code', f.place, 'US zip codes as is; other countries with the country code first ("GB SW1A", "DE 10115"). A town name works too.'),
      field('Forecast length', f.days),
      field('Temperatures', f.units),
      field('Channel number', f.number, 'Leave empty to take the next free number'),
      field('Channel name', f.name)];
  const m = u.music;
  const musicLine = m ? (m.pending ? `${m.ready} of ${m.total} tracks ready, downloading${m.downloading ? `: ${m.downloading}` : '…'}`
    : `${m.ready} track${m.ready === 1 ? '' : 's'} ready · ${m.minutes} min${m.failed ? ` · ${m.failed} failed` : ''}${m.own ? ` · ${m.own} of your own` : ''}`) : '';
  const rescan = (btn) => busy(btn, async () => { const r = await api(`/api/music/${m.set}/rescan`, { method: 'POST' }); toast(r.added ? `Found ${r.added} new file${r.added === 1 ? '' : 's'}` : 'Checking the folder and retrying downloads'); setTimeout(route, 1500); });
  return h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, u.name),
      u.enabled ? h('span', { class: 'badge ok' }, `channel ${u.channel.number}`) : h('span', { class: 'badge' }, 'off'),
      h('span', { class: 'spacer' }),
      u.enabled ? h('a', { class: 'btn small ghost', href: `#/channels/${u.channel.id}` }, 'Channel page') : null,
      u.enabled ? h('a', { class: 'btn small ghost', href: stremioLink(u.channel.id) }, 'Open in Stremio') : null),
    h('p', { class: 'hint', style: { marginBottom: '12px' } }, u.description),
    h('div', { class: 'grid-form' }, ...settings),
    sports ? sp.below : null,
    resolved,
    news ? h('p', { class: 'hint', style: { marginTop: '10px' } }, 'The background is Bing\'s picture of the day (the last eight, one per song, each with its credit). The music plays about 9 dB below the weather channel.') : null,
    m ? h('div', { class: 'field', style: { marginTop: '12px' } }, `Music: ${m.name}`,
      h('span', { class: 'hint' }, `${m.description} ${musicLine}`),
      h('span', { class: 'hint' }, `Add your own files to ${m.folder} on the server and press Rescan; they join the rotation. Downloads start when the channel is turned on.`)) : null,
    h('div', { class: 'row', style: { marginTop: '14px' } },
      h('label', { class: 'check' }, f.enabled, 'Enabled'),
      h('span', { class: 'spacer' }),
      m ? h('button', { class: 'btn ghost', onclick: (e) => rescan(e.currentTarget) }, 'Rescan music') : null,
      h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, 'Save')));
}

/**
 * The sports channel's settings: the state, the checklist of its teams (loaded from the server, which builds
 * the team list the first time), more sports, and the over-the-air channels. Returns { fields, below, body }.
 */
function sportsSettings(u) {
  const c = u.config || {};
  const info = u.sports || { states: {}, extras: [], defaultOta: {} };
  const state = h('select', {}, h('option', { value: '' }, 'Choose a state…'),
    Object.entries(info.states).map(([k, name]) => h('option', { value: k, selected: k === c.state }, name)));
  const extras = Object.fromEntries(info.extras.map((x) => [x.key, h('input', { type: 'checkbox', checked: !!c.extras?.[x.key] })]));
  const otaText = (o) => Object.entries(o || {}).map(([k, v]) => `${k} = ${v}`).join('\n');
  const ota = h('textarea', { rows: 5, placeholder: 'One network per line, as ESPN names it:\nFOX = 9\nNBC = 11', style: { width: '100%' } }, otaText(c.ota));
  const teamBox = h('div', { class: 'teams' });
  let teams = null; // [{ key, el }] once loaded
  let shownState = c.state || '';
  let timer = null;
  const group = (title, list) => h('div', { class: 'team-group' }, h('div', { class: 'team-group-title' }, title),
    ...list.map((t) => h('label', { class: 'check' }, t.el, `${t.name} · ${t.league}${t.level === 'college' && !t.d1 ? ' (not Division I)' : ''}`)));
  const load = async () => {
    clearTimeout(timer);
    const st = state.value;
    if (!st) { teams = null; teamBox.replaceChildren(h('span', { class: 'hint' }, 'Choose a state to list its teams.')); return; }
    const r = await api(`/api/sports/teams?state=${st}`).catch((e) => ({ error: e.message }));
    if (state.value !== st) return;
    if (r.error) { teamBox.replaceChildren(h('span', { class: 'hint' }, `Could not list the teams: ${r.error}`)); return; }
    if (!r.index.ready) {
      teams = null;
      const pct = r.index.total ? ` (${Math.round((100 * r.index.done) / r.index.total)}%)` : '';
      teamBox.replaceChildren(h('span', { class: 'hint' }, r.index.error && !r.index.building
        ? `The team list could not be built: ${r.index.error}. Save anyway and it is tried again.`
        : `Finding every team's home state, a one-time job of about a minute${pct}… You can save now; the channel uses the default teams until you pick.`));
      timer = setTimeout(() => { if (teamBox.isConnected) load(); }, 3000); // stops once the page is left
      return;
    }
    teams = r.teams.map((t) => ({ ...t, el: h('input', { type: 'checkbox', checked: t.on }) }));
    const pro = teams.filter((t) => t.level === 'pro');
    const college = teams.filter((t) => t.level === 'college');
    const schools = [...new Set(college.map((t) => t.name))];
    const all = (on) => teams.forEach((t) => { t.el.checked = on(t); });
    teamBox.replaceChildren(
      h('div', { class: 'row', style: { gap: '8px', margin: '4px 0 8px' } },
        h('span', { class: 'hint', style: { margin: 0 } }, `${teams.length} teams in ${info.states[st]}.`),
        h('button', { class: 'btn small ghost', onclick: () => all(() => true) }, 'All'),
        h('button', { class: 'btn small ghost', onclick: () => all(() => false) }, 'None'),
        h('button', { class: 'btn small ghost', onclick: () => all((t) => t.level === 'pro' || t.d1) }, 'Pro and Division I')),
      pro.length ? group('Pro', pro) : null,
      ...schools.map((s) => group(s, college.filter((t) => t.name === s))),
      teams.length ? null : h('span', { class: 'hint' }, 'No teams found in this state.'));
  };
  state.addEventListener('change', () => {
    // A new state brings its own over-the-air channels when the box still holds the old state's.
    if (otaText(info.defaultOta[shownState] || {}) === ota.value.trim() || !ota.value.trim()) ota.value = otaText(info.defaultOta[state.value] || {});
    shownState = state.value;
    load();
  });
  load();
  return {
    fields: [h('label', { class: 'field' }, 'State', state, h('span', { class: 'hint' }, 'Its pro and college teams are listed below.'))],
    below: h('div', { style: { marginTop: '12px' } },
      h('div', { class: 'field' }, 'Teams', teamBox),
      h('div', { class: 'field', style: { marginTop: '12px' } }, 'More sports',
        h('div', { class: 'grid-form' }, ...info.extras.map((x) => h('label', { class: 'check' }, extras[x.key], x.name))),
        h('span', { class: 'hint' }, 'Each shows its latest event: the result, or LIVE with the leader while it is on.')),
      h('label', { class: 'field', style: { marginTop: '12px' } }, 'Over-the-air channels', ota,
        h('span', { class: 'hint' }, 'When a live game is on one of these networks, its card says which channel to turn to. ESPN names networks like FOX, CBS, NBC, ABC or a station like KSTC.'))),
    body: () => ({
      state: state.value,
      // Until the list has loaded, the server keeps (or picks) the state's default teams.
      ...(teams ? { teams: teams.filter((t) => t.el.checked).map((t) => t.key) } : {}),
      extras: Object.fromEntries(Object.entries(extras).map(([k, el]) => [k, el.checked])),
      ota: ota.value,
    }),
  };
}

// ---------------------------------------------------------------- settings

async function viewSettings() {
  const s = await api('/api/settings');
  const addons = h('textarea', { placeholder: 'https://addon.example/your-debrid-config/manifest.json' }, (s.streamAddons || []).join('\n'));
  const meta = h('input', { type: 'url', value: s.metaAddon, style: { width: '100%' } });
  const tz = h('input', { type: 'text', value: s.timezone, list: 'tzlist' });
  const tzlist = h('datalist', { id: 'tzlist' }, (Intl.supportedValuesOf?.('timeZone') || []).map((z) => h('option', { value: z })));
  const pub = h('input', { type: 'url', value: s.publicUrl, placeholder: `${location.origin}`, style: { width: '100%' } });
  const res = h('select', {}, [2160, 1440, 1080, 720, 576, 480].map((r) => h('option', { value: r, selected: r === s.defaultResolution }, `${r}p`)));
  const oneStream = h('input', { type: 'checkbox', checked: s.oneStreamPerIp !== false });
  const prefer = h('input', { type: 'text', value: (s.preferKeywords || []).join(', '), placeholder: 'e.g. Superfan, Extended' });
  const block = h('input', { type: 'text', value: (s.blockKeywords || []).join(', '), placeholder: 'e.g. YIFY, YTS' });
  const prefetch = h('input', { type: 'number', min: 0, max: 60, value: s.prefetchMinutes ?? 10 });
  const testOut = h('div', {});
  const test = (btn) => busy(btn, async () => {
    const urls = addons.value.split('\n').map((x) => x.trim()).filter(Boolean);
    if (!urls.length) return toast('Add an addon URL first', true);
    testOut.replaceChildren();
    for (const url of urls) {
      try {
        const r = await api('/api/test-addon', { method: 'POST', body: { url } });
        testOut.append(h('div', { class: 'panel', style: { background: 'var(--panel-2)' } },
          h('div', { class: 'row' }, h('b', {}, r.name || r.base), r.playable ? h('span', { class: 'badge ok' }, `${r.playable} playable`) : h('span', { class: 'badge warn' }, 'nothing playable')),
          h('div', { class: 'muted', style: { fontSize: '12px' } }, `Test title Modern Family S01E01: ${r.total} streams, ${r.withUrl} with direct links, ${r.playable} cached & usable.`),
          r.hint ? h('p', { class: 'hint' }, r.hint) : null,
          r.error ? h('p', { class: 'hint' }, r.error) : null,
          r.sample?.map((x) => h('div', { style: { fontSize: '12px' } }, `▶ ${x.resolution || '?'}p ${x.cached ? '(cached) ' : ''}${x.label}`))));
      } catch (e) {
        testOut.append(h('div', { class: 'panel' }, h('b', {}, url.replace(/\/\/([^/]+)\/.*/, '//$1/…')), h('p', { class: 'hint' }, e.message)));
      }
    }
  });
  const save = (btn) => busy(btn, async () => {
    await api('/api/settings', { method: 'PUT', body: { streamAddons: addons.value, metaAddon: meta.value, timezone: tz.value, publicUrl: pub.value, defaultResolution: Number(res.value), oneStreamPerIp: oneStream.checked, preferKeywords: prefer.value, blockKeywords: block.value, prefetchMinutes: Number(prefetch.value) } });
    state.info = await api('/api/info');
    state.tz = state.info.timezone;
    toast('Settings saved');
  });
  $view.replaceChildren(
    h('h1', {}, 'Settings'), h('p', { class: 'sub' }, 'Stored in the container\'s data volume.'),
    h('div', { class: 'panel' },
      h('h2', {}, 'Debrid stream addons'),
      h('p', { class: 'hint', style: { marginTop: '-6px', marginBottom: '10px' } },
        'Paste the manifest URL of each Stremio addon you have configured with your debrid service, one per line. ',
        'Your debrid key is already part of that URL. Basic Cable asks all of them and only uses cached, direct links.'),
      addons,
      h('div', { class: 'row', style: { marginTop: '10px' } }, h('button', { class: 'btn', onclick: (e) => test(e.currentTarget) }, 'Test addons')),
      testOut),
    h('div', { class: 'panel' },
      h('div', { class: 'grid-form' },
        h('label', { class: 'field' }, 'Timezone for schedules', tz, tzlist),
        h('label', { class: 'field' }, 'Default resolution for new channels', res)),
      h('label', { class: 'field', style: { marginTop: '12px' } }, 'Public URL of this server (optional)', pub,
        h('span', { class: 'hint' }, 'Leave empty to use whatever address Stremio used to install the addon. Set it if you use a reverse proxy.')),
      h('label', { class: 'field', style: { marginTop: '12px' } }, 'Metadata addon', meta,
        h('span', { class: 'hint' }, 'Used for search, episode lists and runtimes. Cinemeta is what Stremio itself uses.')),
      h('div', { class: 'grid-form', style: { marginTop: '12px' } },
        h('label', { class: 'field' }, 'Prefer releases containing', prefer,
          h('span', { class: 'hint' }, 'Comma separated. A match beats every other release, even at a different resolution. "Superfan" picks The Office extended episodes.')),
        h('label', { class: 'field' }, 'Never use releases containing', block,
          h('span', { class: 'hint' }, 'Comma separated, whole words, every channel. CAM, telesync and TVSYNC releases are always skipped.')),
        h('label', { class: 'field' }, 'Prepare streams ahead (minutes)', prefetch,
          h('span', { class: 'hint' }, 'Find, pick and check each program’s file this long before it airs, so tuning in starts right away. 0 turns it off.'))),
      h('label', { class: 'check', style: { marginTop: '14px' } }, oneStream, 'One stream per viewer IP'),
      h('p', { class: 'hint' }, 'Each device watches one channel at a time. Switching channels releases the previous one right away, and stops it if nobody else is watching, instead of leaving it running for a minute.')),
    h('div', { class: 'row' }, h('span', { class: 'spacer' }), h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, 'Save settings')),
    nuvioPanel(), accessPanel(s),
    backupPanel());
}

const STATUS_LABELS = { available: 'Available', restricted: 'Restricted', unused: 'Unused' };

/** Nuvio server sign-in, its profiles, and every addon found on them with its status. */
function nuvioPanel() {
  const panel = h('div', { class: 'panel', style: { marginTop: '16px' } }, h('p', { class: 'muted' }, 'Loading…'));
  const render = ({ nuvio, addons, statuses }) => {
    const profileName = (i) => nuvio?.profiles?.find((p) => p.index === i)?.name || `Profile ${i}`;
    let top;
    if (!nuvio || !nuvio.signedIn) {
      const url = h('input', { type: 'url', value: nuvio?.url || '', placeholder: 'https://nuvio.example.com', style: { width: '100%' } });
      const email = h('input', { type: 'text', value: nuvio?.email || '', placeholder: 'you@example.com', autocomplete: 'username' });
      const password = h('input', { type: 'password', autocomplete: 'current-password' });
      password.className = 'pw';
      const connect = (btn) => busy(btn, async () => {
        render({ ...(await api('/api/nuvio/connect', { method: 'POST', body: { url: url.value, email: email.value, password: password.value } })), statuses });
        toast('Connected to Nuvio');
      });
      top = h('div', {},
        nuvio?.error ? h('p', { class: 'hint', style: { color: 'var(--warn)' } }, nuvio.error) : null,
        h('label', { class: 'field' }, 'Nuvio server (the Backend URL your Nuvio apps use)', url),
        h('div', { class: 'grid-form', style: { marginTop: '10px' } },
          h('label', { class: 'field' }, 'Account email', email),
          h('label', { class: 'field' }, 'Password', password)),
        h('p', { class: 'hint' }, 'Used once to sign in. Basic Cable keeps only the session token, never the password.'),
        h('div', { class: 'row', style: { marginTop: '10px' } }, h('button', { class: 'btn primary', onclick: (e) => connect(e.currentTarget) }, 'Connect')));
    } else {
      top = h('div', {},
        h('div', { class: 'row' },
          h('span', {}, `Signed in as ${nuvio.email} on ${nuvio.url}`),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn small', onclick: (e) => busy(e.currentTarget, async () => { render({ ...(await api('/api/addons/refresh', { method: 'POST' })), statuses }); toast('Addons re-read from Nuvio'); }) }, 'Sync now'),
          h('button', { class: 'btn small ghost danger', onclick: (e) => busy(e.currentTarget, async () => { if (!confirm('Disconnect Nuvio? Addons stay listed with their status.')) return; render({ ...(await api('/api/nuvio', { method: 'DELETE' })), statuses }); }) }, 'Disconnect')),
        nuvio.error ? h('p', { class: 'hint', style: { color: 'var(--warn)' } }, nuvio.error) : null,
        h('p', { class: 'hint' }, `Profiles: ${(nuvio.profiles || []).map((p) => `${p.name}${p.usesPrimaryAddons ? ' (uses main profile\'s addons)' : ''}`).join(', ') || 'none'}`,
          nuvio.lastSync ? ` · last synced ${fmtDay(nuvio.lastSync)} ${fmtTime(nuvio.lastSync)}` : '', ' · re-read daily.'));
    }
    const setStatus = (a, status) => busy(null, async () => {
      const r = await api('/api/addons/status', { method: 'PUT', body: { base: a.base, status } });
      render({ nuvio, addons: r.addons, statuses });
      toast(`${a.name || a.host}: ${STATUS_LABELS[status]}`);
    });
    const rows = addons.map((a) => h('div', { class: `addon-row status-${a.status}` },
      h('div', { class: 'body' },
        h('div', { class: 'row' }, h('b', {}, a.name || a.host), h('span', { class: 'muted', style: { fontSize: '12px' } }, a.host),
          a.origin === 'meta' ? h('span', { class: 'badge' }, 'metadata addon') : null,
          a.origin === 'nuvio' && !a.profiles.length ? h('span', { class: 'badge warn' }, 'no longer in Nuvio') : null,
          a.error ? h('span', { class: 'badge warn', title: a.error }, 'unreachable') : null),
        h('div', { class: 'muted', style: { fontSize: '12px' } },
          [a.resources.length ? `Provides ${a.resources.join(', ')}` : '',
            a.types.length ? `Types: ${a.types.map((t) => t.label).join(', ')}` : '',
            a.catalogs ? `${a.catalogs} catalog${a.catalogs === 1 ? '' : 's'}` : '',
            a.profiles.length ? `In ${a.profiles.map(profileName).join(', ')}` : ''].filter(Boolean).join(' · '))),
      a.origin === 'meta' ? h('span', { class: 'muted', style: { fontSize: '12px' } }, 'Always available')
        : h('div', { class: 'seg' }, statuses.map((st) => h('button', { class: a.status === st ? 'on' : '', onclick: () => a.status !== st && setStatus(a, st) }, STATUS_LABELS[st])))));
    panel.replaceChildren(
      h('h2', {}, 'Nuvio addons'),
      h('p', { class: 'hint', style: { marginTop: '-6px', marginBottom: '12px' } },
        'Reads the addons installed on every profile of your self-hosted Nuvio server. Available: used on every channel (stream addons are asked for streams, catalogs can be browsed). ',
        'Restricted: only on restricted channels. Unused: ignored. New addons start as unused.'),
      top,
      addons.length ? h('div', { class: 'addon-list' }, rows) : null);
  };
  api('/api/addons').then(render).catch((e) => panel.replaceChildren(h('h2', {}, 'Nuvio addons'), h('p', { class: 'hint' }, e.message)));
  return panel;
}

/** The PIN for restricted channels, and starting over with new keys. */
function accessPanel(s) {
  const pin = h('input', { type: 'password', inputmode: 'numeric', maxlength: 8, placeholder: s.hasPin ? '••••' : '4 to 8 digits', autocomplete: 'new-password' });
  pin.className = 'pw';
  const status = h('span', { class: 'muted' }, s.hasPin ? 'A PIN is set.' : 'No PIN set.');
  const savePin = (btn, value) => busy(btn, async () => {
    const r = await api('/api/access/pin', { method: 'PUT', body: { pin: value } });
    status.textContent = r.hasPin ? 'A PIN is set.' : 'No PIN set.';
    pin.value = '';
    toast(value ? 'PIN saved' : 'PIN removed');
  });
  const rotate = (btn) => busy(btn, async () => {
    if (!confirm('Make new keys? Every profile addon URL and restricted channel link handed out so far stops working, and has to be installed again.')) return;
    await api('/api/access/rotate', { method: 'POST' });
    toast('New keys made: reinstall the profile addon URLs from the Connect page');
  });
  return h('div', { class: 'panel' },
    h('h2', {}, 'Restricted channels'),
    h('p', { class: 'hint', style: { marginTop: '-6px', marginBottom: '12px' } },
      'Mark a channel as restricted in its settings. It then needs this PIN, or one of the Nuvio profiles you allow (each profile has its own addon URL on the Connect page). Five wrong PINs from one device lock PIN entry for 15 minutes.'),
    h('div', { class: 'row' }, h('label', { class: 'field' }, 'PIN', pin),
      h('button', { class: 'btn', onclick: (e) => savePin(e.currentTarget, pin.value.trim()) }, 'Set PIN'),
      h('button', { class: 'btn ghost', onclick: (e) => savePin(e.currentTarget, '') }, 'Remove PIN'), status),
    h('div', { class: 'row', style: { marginTop: '12px' } },
      h('button', { class: 'btn ghost danger', onclick: (e) => rotate(e.currentTarget) }, 'Make new keys'),
      h('span', { class: 'hint' }, 'Revokes every restricted link and profile URL, e.g. if one was shared by mistake.')));
}

function backupPanel() {
  const withSettings = h('input', { type: 'checkbox' });
  const file = h('input', { type: 'file', accept: '.json,application/json' });
  const replace = h('input', { type: 'checkbox' });
  const importSettings = h('input', { type: 'checkbox' });
  const preview = h('div', { class: 'hint' });
  let backup = null;
  file.addEventListener('change', async () => {
    backup = null;
    preview.textContent = '';
    const f = file.files[0];
    if (!f) return;
    try {
      backup = JSON.parse(await f.text());
      if (!['basiccable', 'streamtube'].includes(backup.app) || !Array.isArray(backup.channels)) throw new Error("That file isn't a Basic Cable backup");
      preview.textContent = `${backup.channels.length} channel${backup.channels.length === 1 ? '' : 's'}: ${backup.channels.map((c) => c.name).join(', ')}` +
        (backup.settings ? ' · includes settings' : '');
    } catch (e) {
      backup = null;
      preview.textContent = e.message;
    }
  });
  const restore = (btn) => busy(btn, async () => {
    if (!backup) return toast('Choose a backup file first', true);
    if (replace.checked && !confirm('Replace every channel on this install with the ones in the backup?')) return;
    const r = await api('/api/restore', { method: 'POST', body: { backup, replace: replace.checked, includeSettings: importSettings.checked } });
    toast(`Imported ${r.imported} channel${r.imported === 1 ? '' : 's'}${r.settings ? ' and settings' : ''}; guides are being built`);
    if (r.failedPlaylists?.length) toast(`Couldn't load these playlists: ${r.failedPlaylists.join(', ')}`, true);
  });
  const download = () => { location.href = `/api/backup${withSettings.checked ? '?settings=1' : ''}`; };
  return h('div', { class: 'panel', style: { marginTop: '16px' } },
    h('h2', {}, 'Backup & restore'),
    h('p', { class: 'hint', style: { marginTop: '-6px', marginBottom: '12px' } },
      'Channels, auto-fill pools, wildcards, time slots and where each show left off, as one JSON file you can import into another Basic Cable.'),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: download }, 'Download backup'),
      h('label', { class: 'check' }, withSettings, 'Include settings (contains your debrid addon URLs and keys)')),
    h('div', { class: 'row', style: { marginTop: '16px' } }, file),
    preview,
    h('div', { class: 'row', style: { marginTop: '10px' } },
      h('label', { class: 'check' }, replace, 'Replace existing channels'),
      h('label', { class: 'check' }, importSettings, 'Also restore settings from the file'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', onclick: (e) => restore(e.currentTarget) }, 'Import')));
}

// ---------------------------------------------------------------- playlists

async function viewPlaylists(id) {
  const { playlists } = await api('/api/playlists');
  const open = playlists.find((p) => String(p.id) === id);
  $view.replaceChildren(
    h('h1', {}, 'Playlists'),
    h('p', { class: 'sub' }, 'Live TV from M3U playlists. Add a playlist, pick channels from it, and they join the guide, Stremio and your own playlist like any other channel.'),
    open ? '' : addPlaylistPanel(),
    ...(open ? [playlistPanel(open, true), playlistBrowser(open)] : playlists.map((p) => playlistPanel(p))));
}

/** A link or a file, a name and a guide link. `body()` is what the API takes. */
function playlistFields(p = null) {
  const f = {
    url: h('input', { type: 'url', placeholder: p?.host ? `${p.host}/… (leave empty to keep it)` : 'https://example.com/playlist.m3u' }),
    file: h('input', { type: 'file', accept: '.m3u,.m3u8,audio/x-mpegurl,application/vnd.apple.mpegurl' }),
    name: h('input', { type: 'text', value: p?.name || '', placeholder: 'optional' }),
    guide: h('input', { type: 'url', placeholder: p?.customGuide ? `${p.guideHost}/… (leave empty to keep it)` : p?.guideHost ? `${p.guideHost} (from the playlist)` : 'optional XMLTV link' }),
    start: h('input', { type: 'number', min: 1, max: 99999, step: 1, value: p?.startNumber ?? '', placeholder: 'auto' }),
  };
  const field = (label, el, hint) => h('label', { class: 'field' }, label, el, hint ? h('span', { class: 'hint' }, hint) : null);
  return {
    el: h('div', { class: 'grid-form' }, field('Playlist link', f.url, 'M3U or M3U8. A link to a single live stream works too'), field('Or a file', f.file),
      field('Name', f.name), field('TV guide link', f.guide, 'Only needed when the playlist doesn\'t name its own'),
      field('Starting channel', f.start, p?.channels.length ? 'A new number moves the channels you already added from this playlist' : 'For example 200, to number its channels 200, 201, 202… Empty: the next free number')),
    async body() {
      const b = { name: f.name.value.trim(), startNumber: f.start.value };
      if (f.url.value.trim()) b.url = f.url.value.trim();
      else if (f.file.files[0]) b.text = await f.file.files[0].text();
      if (f.guide.value.trim()) b.guideUrl = f.guide.value.trim();
      return b;
    },
  };
}

function addPlaylistPanel() {
  const fields = playlistFields();
  const add = (btn) => busy(btn, async () => {
    const p = await api('/api/playlists', { method: 'POST', body: await fields.body() });
    toast(`${p.name}: ${p.entries} channel${p.entries === 1 ? '' : 's'}${p.skipped ? `, ${p.skipped} skipped` : ''}`);
    location.hash = `#/playlists/${p.id}`;
  });
  return h('div', { class: 'panel' }, h('h2', {}, 'Add a playlist'), fields.el,
    h('div', { class: 'row', style: { marginTop: '14px' } }, h('span', { class: 'hint' }, 'Use playlists you are entitled to watch. Links stay on this server.'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', onclick: (e) => add(e.currentTarget) }, 'Add playlist')));
}

function playlistPanel(p, open = false) {
  const missing = p.channels.filter((c) => c.missing);
  const refresh = (btn) => busy(btn, async () => { await api(`/api/playlists/${p.id}/refresh`, { method: 'POST' }); toast('Playlist refreshed; its guide is loading'); route(); });
  const remove = (btn) => {
    const n = p.channels.length;
    if (!confirm(`Remove the playlist "${p.name}"${n ? ` and the ${n} channel${n === 1 ? '' : 's'} made from it` : ''}?`)) return;
    busy(btn, async () => { await api(`/api/playlists/${p.id}?channels=1`, { method: 'DELETE' }); toast('Playlist removed'); if (open) location.hash = '#/playlists'; else route(); });
  };
  const edit = () => {
    const fields = playlistFields(p);
    openModal(h('h2', {}, `Edit ${p.name}`), fields.el, h('div', { class: 'row', style: { marginTop: '14px' } },
      p.customGuide ? h('button', { class: 'btn ghost', onclick: (e) => busy(e.currentTarget, () => save({ guideUrl: '' })) }, 'Remove my guide link') : null,
      h('span', { class: 'spacer' }), h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: (e) => busy(e.currentTarget, async () => save(await fields.body())) }, 'Save')));
  };
  const save = async (body) => { await api(`/api/playlists/${p.id}`, { method: 'PUT', body }); closeModal(); toast('Playlist saved'); route(); };
  const guide = p.guideError ? `TV guide failed: ${p.guideError}` : p.guideHost ? `TV guide from ${p.guideHost}` : 'no TV guide';
  return h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, p.name), h('span', { class: 'badge' }, `${p.entries} channels`),
      p.channels.length ? h('span', { class: 'badge ok' }, `${p.channels.length} in use`) : null,
      p.startNumber ? h('span', { class: 'badge' }, `from channel ${p.startNumber}`) : null,
      p.error ? h('span', { class: 'badge warn', title: p.error }, '⚠ refresh failed') : null,
      h('span', { class: 'spacer' }),
      open ? h('a', { class: 'btn small ghost', href: '#/playlists' }, 'All playlists') : h('a', { class: 'btn small primary', href: `#/playlists/${p.id}` }, 'Pick channels'),
      p.host ? h('button', { class: 'btn small ghost', onclick: (e) => refresh(e.currentTarget) }, 'Refresh') : null,
      h('button', { class: 'btn small ghost', onclick: edit }, 'Edit'),
      h('button', { class: 'btn small danger', onclick: (e) => remove(e.currentTarget) }, 'Remove')),
    h('p', { class: 'hint' }, `${p.host ? `From ${p.host}, updated ${fmtDay(p.fetchedAt)} ${fmtTime(p.fetchedAt)}` : 'From a file'} · ${guide}${p.skipped ? ` · ${p.skipped} skipped (films, protected or unsupported streams)` : ''}`),
    p.error ? h('p', { class: 'hint' }, p.error) : null,
    missing.length ? h('p', { class: 'hint' }, `No longer in the playlist: ${missing.map((c) => `${c.number} ${c.name}`).join(', ')}. They keep trying their last known link.`) : null);
}

/** Search a playlist's channels, tick some, and add them. */
function playlistBrowser(p) {
  const PAGE = 100;
  const picked = new Map(); // key -> name
  const q = h('input', { type: 'text', placeholder: 'Search channels', 'aria-label': 'Search channels', style: { flex: 1 } });
  const group = h('select', { 'aria-label': 'Group' }, h('option', { value: '' }, 'All groups'));
  const list = h('div', { class: 'live-list' });
  const more = h('button', { class: 'btn ghost', onclick: (e) => busy(e.currentTarget, () => load(true)) }, 'Show more');
  const count = h('span', { class: 'hint' });
  const add = h('button', { class: 'btn primary', disabled: true, onclick: (e) => busy(e.currentTarget, async () => {
    const r = await api(`/api/playlists/${p.id}/channels`, { method: 'POST', body: { keys: [...picked.keys()] } });
    toast(r.created.length === 1 ? `${r.created[0].name} is now channel ${r.created[0].number}` : r.created.length ? `Added ${r.created.length} channels, ${r.created[0].number} to ${r.created.at(-1).number}` : 'Those channels are already added');
    route();
  }) }, 'Add channels');
  const sync = () => { add.disabled = !picked.size; add.textContent = picked.size ? `Add ${picked.size} channel${picked.size === 1 ? '' : 's'}` : 'Add channels'; };
  let shown = 0;
  let request = 0;
  const load = async (next = false) => {
    const mine = ++request;
    if (!next) shown = 0;
    const r = await api(`/api/playlists/${p.id}/entries?q=${enc(q.value)}&group=${enc(group.value)}&skip=${shown}&limit=${PAGE}`);
    if (mine !== request) return; // a newer search is on its way
    if (group.options.length === 1) group.append(...r.groups.map((g) => h('option', { value: g.name }, `${g.name} (${g.count})`)));
    const rows = r.entries.map((e) => h('label', { class: 'live-row' },
      h('input', { type: 'checkbox', checked: e.channel != null || picked.has(e.key), disabled: e.channel != null,
        onchange: (ev) => { if (ev.target.checked) picked.set(e.key, e.name); else picked.delete(e.key); sync(); } }),
      poster(e.logo), h('span', { class: 'name' }, e.name), h('span', { class: 'muted' }, e.group),
      e.channel != null ? h('span', { class: 'badge ok' }, `channel ${e.channel}`) : null));
    if (next) list.append(...rows); else list.replaceChildren(...rows);
    shown += r.entries.length;
    more.hidden = shown >= r.total;
    count.textContent = r.total ? `Showing ${shown} of ${r.total}` : 'Nothing matches';
  };
  const search = () => load().catch((e) => toast(e.message, true));
  let timer;
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 250); });
  group.addEventListener('change', search);
  search();
  return h('div', { class: 'panel' }, h('div', { class: 'row' }, q, group, add), list, h('div', { class: 'row' }, count, more));
}

// ---------------------------------------------------------------- stats

const mbps = (bits) => (bits == null ? '–' : `${(bits / 1e6).toFixed(bits < 1e7 ? 1 : 0)} Mbit/s`);
const gb = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

/** One measure over time: a line, a crosshair, and the value under the pointer. `top` fixes the scale. */
function timeChart(title, points, fmt, top) {
  const W = 600, H = 120, SPAN = 15 * MIN;
  const end = points.at(-1)?.t ?? Date.now();
  const max = top || Math.max(1e6, ...points.map((p) => p.v)) * 1.15;
  const x = (t) => W - ((end - t) / SPAN) * W;
  const y = (v) => H - (Math.min(v, max) / max) * H;
  const svg = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const plot = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${title}, last 15 minutes` });
  for (const g of [0, 0.5, 1]) plot.append(svg('line', { x1: 0, x2: W, y1: H * g, y2: H * g, class: 'grid' }));
  plot.append(svg('polyline', { points: points.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' '), class: 'line' }));
  const cross = h('i', { class: 'cross', hidden: true });
  const readout = h('span', { class: 'muted' }, 'last 15 minutes');
  const box = h('div', { class: 'plot',
    onpointermove: (e) => {
      if (!points.length) return;
      const r = box.getBoundingClientRect();
      const t = end - (1 - (e.clientX - r.left) / r.width) * SPAN;
      const p = points.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
      cross.hidden = false;
      cross.style.left = `${(x(p.t) / W) * 100}%`;
      readout.textContent = `${fmt(p.v)} at ${fmtTime(p.t, { second: '2-digit' })}`;
    },
    onpointerleave: () => { cross.hidden = true; readout.textContent = 'last 15 minutes'; } },
  plot, cross, h('small', { class: 'ymax' }, fmt(max)));
  return h('div', { class: 'panel chart' }, h('div', { class: 'row' }, h('h3', { style: { margin: 0 } }, title), h('span', { class: 'spacer' }), readout),
    box, h('div', { class: 'times' }, h('span', {}, '15 min ago'), h('span', {}, 'now')));
}

/** Whether a stream keeps up with real time, as a badge. */
function healthBadge(ahead, speed) {
  if (ahead == null) return h('span', { class: 'badge' }, 'starting');
  if (ahead < 0) return h('span', { class: 'badge warn' }, `⚠ ${-ahead}s behind`);
  if (speed != null && speed < 1.1) return h('span', { class: 'badge warn' }, '⚠ barely keeping up');
  return h('span', { class: 'badge ok' }, `✓ ${ahead}s buffered`);
}

async function viewStats() {
  const tiles = h('div', { class: 'stat-tiles' });
  const charts = h('div', { class: 'stat-charts' });
  const streams = h('div', { class: 'panel', style: { overflowX: 'auto' } });
  $view.replaceChildren(h('h1', {}, 'Stats'), h('p', { class: 'sub' }, 'What the server is doing right now. Updates every 5 seconds.'), tiles, streams, charts);
  const tile = (label, value, note) => h('div', { class: 'panel tile' }, h('div', { class: 'muted' }, label), h('b', {}, value), h('small', { class: 'muted' }, note));
  const load = async () => {
    let s;
    try { s = await api('/api/stats'); } catch (e) { return toast(e.message, true); }
    const watching = new Set(s.channels.flatMap((c) => [...c.viewers, ...c.transcodes.flatMap((t) => t.viewers)]));
    const transcodes = s.channels.flatMap((c) => c.transcodes).filter((t) => t.mode === 'transcoding').length;
    tiles.replaceChildren(
      tile('CPU', s.cpu.percent == null ? '–' : `${s.cpu.percent}%`, `of ${s.cpu.cores} core${s.cpu.cores === 1 ? '' : 's'}`),
      tile('Memory', `${Math.round((1 - s.memory.free / s.memory.total) * 100)}%`, `${gb(s.memory.total - s.memory.free)} of ${gb(s.memory.total)}`),
      tile('Sending to players', mbps(s.sent.rate), `${gb(s.sent.total)} since the server started`),
      tile('Playing', `${s.channels.length} channel${s.channels.length === 1 ? '' : 's'}`, `${transcodes} transcoding · ${watching.size} device${watching.size === 1 ? '' : 's'}`),
      s.buffer ? tile('Buffer space', `${Math.round((1 - s.buffer.free / s.buffer.total) * 100)}% used`, `${gb(s.buffer.free)} free`) : '');
    const row = (cells) => h('tr', {}, cells.map((c) => h('td', {}, c)));
    const cpu = (n) => (n == null ? '–' : `${n}%`);
    streams.replaceChildren(h('h2', {}, 'Streams'), s.channels.length
      ? h('table', { class: 'slots stats' },
        h('tr', {}, ['Channel', 'Version', 'Bitrate', 'Speed', 'CPU', 'Keeping up', 'Devices'].map((t) => h('th', {}, t))),
        s.channels.map((c) => [
          row([[h('b', {}, `${c.number} · ${c.name}`), h('div', { class: 'muted' }, c.title || c.message || c.state)],
            ['Original', h('div', { class: 'muted' }, [c.height && `${c.height}p`, c.codec, c.reencoding && 're-encoding'].filter(Boolean).join(' · '))],
            mbps(c.bitrate), '–', cpu(c.cpu), healthBadge(c.ahead), c.viewers.join(', ') || '–']),
          c.transcodes.map((t) => row(['',
            [t.resolution, h('div', { class: 'muted' }, t.mode === 'copying' ? 'passed on as it is' : t.mode)],
            [mbps(t.bitrate), c.bitrate && t.bitrate < c.bitrate ? h('div', { class: 'muted' }, `${Math.round((1 - t.bitrate / c.bitrate) * 100)}% smaller`) : null],
            t.speed == null ? '–' : `${t.speed.toFixed(1)}×`, cpu(t.cpu), healthBadge(t.ahead, t.speed), t.viewers.join(', ') || '–']))]))
      : h('p', { class: 'muted' }, 'Nothing is playing. Tune in to a channel and it shows up here.'),
    h('p', { class: 'hint' }, 'Speed is how fast video is transcoded compared to real time: below 1× players will stall. CPU here is per core, so 200% is two cores. "Original" is what the server downloads, once per channel.'));
    // Redrawing under the pointer would drop the reading.
    if (!charts.matches(':hover')) {
      charts.replaceChildren(timeChart('CPU', s.history.map((p) => ({ t: p.t, v: p.cpu })), (v) => `${Math.round(v)}%`, 100),
        timeChart('Sending to players', s.history.map((p) => ({ t: p.t, v: p.sent })), mbps));
    }
  };
  every(5000, load);
}

// ---------------------------------------------------------------- connect

async function viewConnect() {
  const [i, access] = await Promise.all([api('/api/info'), api('/api/access').catch(() => ({ hasPin: false, profiles: [] }))]);
  // `value` is the text, or a function that fills the box in (and again when it changes).
  const copyRow = (label, value, extra) => {
    const input = h('input', { type: 'text', readonly: true, 'aria-label': label, onclick: (e) => e.target.select() });
    if (typeof value === 'function') value(input);
    else input.value = value;
    return h('div', { style: { marginBottom: '14px' } },
      h('div', { class: 'muted', style: { fontSize: '12px', marginBottom: '4px' } }, label),
      h('div', { class: 'copy' }, input,
        h('button', { class: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(input.value); toast('Copied'); } catch { toast('Select the text and copy it manually', true); } } }, 'Copy'), extra));
  };
  // Playlist and guide links follow the starting channel as it is typed.
  const start = h('input', { type: 'number', min: 1, max: 99999, placeholder: 'e.g. 200', oninput: () => links.forEach((show) => show()) });
  const links = [];
  const numbered = (url) => (input) => {
    const show = () => { input.value = url + (start.value && start.checkValidity() ? `${url.includes('?') ? '&' : '?'}start=${start.value}` : ''); };
    links.push(show);
    show();
  };
  const local = /\/\/(localhost|127\.0\.0\.1)/.test(i.manifestUrl);
  $view.replaceChildren(
    h('h1', {}, 'Connect'), h('p', { class: 'sub' }, 'Add Basic Cable to Stremio or any IPTV player.'),
    h('div', { class: 'panel' },
      h('h2', {}, 'Stremio'),
      local ? h('p', { class: 'hint', style: { color: 'var(--warn)' } }, 'You opened this page via localhost, so this URL only works on this machine. Open the web UI through the server\'s LAN address (or set the Public URL in Settings) to get a link other devices can use.') : null,
      copyRow('Addon manifest URL', i.manifestUrl, i.manifestUrl.startsWith('https://') ? h('a', { class: 'btn primary', href: i.manifestUrl.replace(/^https:\/\//, 'stremio://') }, 'Install') : null),
      i.manifestUrl.startsWith('https://') ? null : h('p', { class: 'hint' }, 'To install, copy this URL, open Stremio → Addons, paste it into the search box at the top and press Install. (A one-click link only works for https addresses.)'),
      h('p', { class: 'hint' }, 'Channels appear under Discover → TV → Basic Cable. Opening a channel joins whatever is on, at the current point in the episode. The "Start over" stream plays the current program from the beginning, and "Skip" cuts it short and starts the next program in the guide now.'),
      h('p', { class: 'hint' }, 'Stremio desktop, Android and Android TV accept a plain http:// LAN address. Stremio Web (web.stremio.com) requires https — put Basic Cable behind a reverse proxy with a certificate if you use it there.')),
    h('div', { class: 'panel' },
      h('h2', {}, 'IPTV players (VLC, Kodi, TiviMate, Jellyfin, Plex…)'),
      h('div', { class: 'row', style: { marginBottom: '14px' } }, h('label', { class: 'field' }, 'Starting channel', start),
        h('span', { class: 'hint', style: { flex: 1 } }, 'Optional. Numbers the channels from here in your player, so they get their own block: 200 makes the first channel 200. Your channel numbers here stay as they are.')),
      copyRow('M3U playlist', numbered(i.m3uUrl)),
      copyRow('XMLTV guide', numbered(i.epgUrl)),
      h('h3', {}, 'Lower-bandwidth playlists'),
      h('p', { class: 'hint' }, 'The same channels and guide, transcoded on this server to a smaller picture and bitrate. The server still downloads the original file, and transcoding needs CPU for each channel and resolution being watched.'),
      i.playlistResolutions.map((r) => copyRow(`M3U playlist, ${r}`, numbered(`${i.m3uUrl}?res=${r}`))),
      access.hasPin ? h('p', { class: 'hint' }, 'Add ?pin=<your PIN> to both URLs to include the channels the PIN unlocks.') : null),
    access.profiles.length ? h('div', { class: 'panel' },
      h('h2', {}, 'Nuvio profiles'),
      h('p', { class: 'hint', style: { marginTop: '-6px', marginBottom: '12px' } },
        'Install each profile\'s own addon URL in that Nuvio profile. It shows the regular channels plus the restricted ones you allowed for that profile. Treat these URLs like passwords.'),
      access.profiles.map((p) => h('div', {},
        h('h3', {}, p.name),
        copyRow('Addon manifest URL', p.manifestUrl),
        copyRow('M3U playlist', numbered(p.m3uUrl))))) : '',
    h('div', { class: 'panel' },
      h('h2', {}, 'Server'),
      h('div', { class: 'muted' }, `ffmpeg: ${i.ffmpeg.ok ? `${i.ffmpeg.version}${i.ffmpeg.burst ? '' : ' (old version: tuning in is slower)'}` : `not found — ${i.ffmpeg.error}`}`),
      h('div', { class: 'muted' }, `Timezone: ${i.timezone}`)));
}

// ---------------------------------------------------------------- router

async function route() {
  state.timers.forEach(clearInterval);
  state.timers = [];
  const [view, arg] = location.hash.replace(/^#\/?/, '').split('/');
  const v = view || 'guide';
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  try {
    if (v === 'channels') await viewChannels(arg);
    else if (v === 'commercials') await viewCommercials();
    else if (v === 'utilities') await viewUtilities();
    else if (v === 'playlists') await viewPlaylists(arg);
    else if (v === 'stats') await viewStats();
    else if (v === 'settings') await viewSettings();
    else if (v === 'connect') await viewConnect();
    else await viewGuide();
  } catch (e) {
    $view.replaceChildren(h('div', { class: 'empty' }, `Something went wrong: ${e.message}`));
  }
}

(async function init() {
  try {
    state.info = await api('/api/info');
    state.offset = state.info.serverTime - Date.now();
    state.tz = state.info.timezone;
  } catch (e) {
    toast(e.message, true);
  }
  startClock();
  window.addEventListener('hashchange', route);
  route();
})();
