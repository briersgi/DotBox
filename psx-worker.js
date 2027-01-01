// Runs PCSX-ReARMed off the main thread. Discs stay as Blobs and are read in blocks on demand, never loaded whole.
if (typeof PSX_WASM === 'undefined') importScripts('psx-engine.js', 'psx-wasm.js');
let M, keys = 0, spare = [], sound = null, filled = 0, shot = null, fmt = 0, fps = 60, card = null, checked = 0, sticks = [0, 0, 0, 0], analog = false, combo = 0, tray = null, count = 1, first = 0, lid = 0;
const call = (i, ...a) => (call.table ||= Object.values(M.asm).find(x => x instanceof WebAssembly.Table)).get(tray[i])(...a), slot = n => (n - first + count) % count; // the disc that starts in the drive is listed first
const OPTIONS = { pcsx_rearmed_bios: 'HLE', pcsx_rearmed_region: 'auto', pcsx_rearmed_memcard1: 'libretro', pcsx_rearmed_memcard2: 'none', pcsx_rearmed_drc: 'disabled', pcsx_rearmed_vibration: 'disabled', pcsx_rearmed_analog_combo: 'l1+r1+select', pcsx_rearmed_frameskip_type: 'disabled', pcsx_rearmed_spu_interpolation: 'simple' };
const strings = new Map();
const cstr = s => { if (!strings.has(s)) { const n = M.lengthBytesUTF8(s) + 1, p = M._malloc(n); M.stringToUTF8(s, p, n); strings.set(s, p); } return strings.get(s); };

// Discs live in the browser's private file system: one folder per game, written once in pieces and read back on demand.
const folder = async (id, create) => (await (await navigator.storage.getDirectory()).getDirectoryHandle('discs', { create })).getDirectoryHandle(id, { create });
async function grip(dir, name, create) { // a handle can stay locked for a moment after the previous game closes
  const h = await dir.getFileHandle(name, { create });
  for (let i = 0; ; i++) try { return await h.createSyncAccessHandle(); } catch (e) { if (i > 14 || e.name === 'NotFoundError') throw e; await new Promise(r => setTimeout(r, 200)); }
}
async function keep({ id, files }) {
  const dir = await folder(id, true), total = files.reduce((n, f) => n + f.blob.size, 0), STEP = 1 << 22, reader = new FileReaderSync(); let done = 0, told = 0;
  for (const f of files) {
    const h = await grip(dir, f.name, true);
    try {
      h.truncate(0);
      for (let at = 0; at < f.blob.size; at += STEP) { const b = new Uint8Array(reader.readAsArrayBuffer(f.blob.slice(at, at + STEP))); if (h.write(b, { at }) !== b.length) throw Error('full'); done += b.length; if (done - told > 2e7) { told = done; postMessage({ progress: done / total }); } }
      await h.flush(); if (await h.getSize() !== f.blob.size) throw Error('full');
    } finally { h.close(); }
  }
  return true;
}
function mount(dir, name, src) { // src is a Blob, or an open file handle with its size
  const FS = M.FS, node = FS.createFile(dir, name, {}, true, false), size = src.size, BLOCK = 1 << 17, cache = new Map(), reader = new FileReaderSync();
  const block = i => { let b = cache.get(i); if (b) { cache.delete(i); cache.set(i, b); return b; } if (src.handle) { b = new Uint8Array(Math.min(BLOCK, size - i * BLOCK)); src.handle.read(b, { at: i * BLOCK }); } else b = new Uint8Array(reader.readAsArrayBuffer(src.slice(i * BLOCK, (i + 1) * BLOCK))); cache.set(i, b); if (cache.size > 32) cache.delete(cache.keys().next().value); return b; };
  const ops = node.node_ops; node.node_ops = { ...ops, getattr: n => ({ ...ops.getattr(n), size }) };
  node.stream_ops = {
    open() {}, close() {},
    llseek(s, off, whence) { const p = whence === 1 ? s.position + off : whence === 2 ? size + off : off; if (p < 0) throw new FS.ErrnoError(28); return p; },
    read(s, buf, at, len, pos) { let n = 0; len = Math.min(len, size - pos); while (n < len) { const i = Math.floor((pos + n) / BLOCK), b = block(i), o = pos + n - i * BLOCK, k = Math.min(len - n, b.length - o); if (k <= 0) break; buf.set(b.subarray(o, o + k), at + n); n += k; } return n; },
  };
}
function env(cmd, p) {
  switch (cmd & 0xffff) {
    case 3: M.HEAPU8[p] = 1; return 1;
    case 9: case 31: M.HEAPU32[p >> 2] = cstr('/'); return 1;
    case 10: fmt = M.HEAP32[p >> 2]; return 1;
    case 15: { const v = OPTIONS[M.UTF8ToString(M.HEAPU32[p >> 2])]; M.HEAPU32[p + 4 >> 2] = v ? cstr(v) : 0; return v ? 1 : 0; }
    case 6: case 60: { const t = M.UTF8ToString(M.HEAPU32[p >> 2]), a = /^ANALOG (ON|OFF)/i.exec(t); if (a) analog = /on/i.test(a[1]); return 1; }
    case 13: tray = M.HEAPU32.slice(p >> 2, (p >> 2) + 5); return 1;
    case 17: M.HEAPU8[p] = 0; return 1;
    case 32: fps = new DataView(M.HEAPU8.buffer).getFloat64(p + 24, true) || fps; return 1;
    case 37: case 16: case 11: case 35: return 1;
  }
  return 0;
}
let grab = false;
function video(p, w, h, pitch) {
  if (!p || !grab || !w || !h) return;
  const at = spare.findIndex(b => b.byteLength === w * h * 4), out = new Uint32Array(at < 0 ? w * h * 4 >> 2 : spare.splice(at, 1)[0]);
  if (fmt === 1) { const s = M.HEAPU32; for (let y = 0; y < h; y++) { let i = p + y * pitch >> 2, o = y * w; for (let x = 0; x < w; x++) { const v = s[i++]; out[o++] = 0xff000000 | (v & 255) << 16 | v & 0xff00 | v >> 16 & 255; } } }
  else { const s = M.HEAPU16; for (let y = 0; y < h; y++) { let i = p + y * pitch >> 1, o = y * w; for (let x = 0; x < w; x++) { const v = s[i++], r = v >> 11, g = fmt === 2 ? v >> 5 & 63 : v >> 5 & 31, b = v & 31, R = fmt === 2 ? r : v >> 10 & 31; out[o++] = 0xff000000 | (b << 3 | b >> 2) << 16 | (fmt === 2 ? g << 2 | g >> 4 : g << 3 | g >> 2) << 8 | (R << 3 | R >> 2); } } }
  shot = { w, h, data: out.buffer };
}
const cardNow = () => { const p = M._retro_get_memory_data(0), n = M._retro_get_memory_size(0); return p && n ? M.HEAPU8.slice(p, p + n) : null; };
const bytes = (b, f) => { const p = M._malloc(b.length); M.HEAPU8.set(b, p); try { return f(p, b.length); } finally { M._free(p); } };

const heard = t => { if (/Auto-enabling dualshock analog/i.test(t)) analog = true; };
async function gather({ files, disc }) { // the open files of one disc
  if (disc) {
    let dir; try { dir = await folder(disc, false); files = await Promise.all(files.map(async f => { const handle = await grip(dir, f.name, false); return { name: f.name, blob: { handle, size: await handle.getSize() }, want: f.size }; })); } catch (e) { throw Error(e.name === 'NotFoundError' ? 'LOST' : 'This disc is in use in another Dotbox tab. Close that tab and try again.'); }
    if (files.some(f => f.blob.size !== f.want)) throw Error('LOST');
  }
  return files;
}
async function open({ discs, sav, at = 0 }) {
  count = discs.length; first = at < count ? at : 0; const sets = []; for (const d of discs) sets.push(await gather(d));
  const wasmBinary = Uint8Array.from(atob(PSX_WASM), c => c.charCodeAt(0));
  M = await create_pcsx_rearmed({ wasmBinary, print: heard, printErr: heard });
  sets.forEach((files, i) => { M.FS.mkdir('/d' + i); for (const f of files) mount('/d' + i, f.name, f.blob); });
  let main = 'd0/' + discs[0].main;
  if (count > 1) { main = 'game.m3u'; M.FS.writeFile('/game.m3u', discs.map((_, i) => (i + first) % count).map(i => '/d' + i + '/' + discs[i].main + '\n').join('')); }
  M._retro_set_environment(M.addFunction(env, 'iii')); M._retro_set_video_refresh(M.addFunction(video, 'viiii'));
  M._retro_set_audio_sample(M.addFunction((l, r) => { if (filled + 2 <= sound.length) { sound[filled++] = l; sound[filled++] = r; } }, 'vii'));
  M._retro_set_audio_sample_batch(M.addFunction((p, n) => { const k = Math.min(n * 2, sound.length - filled); sound.set(M.HEAP16.subarray(p >> 1, (p >> 1) + k), filled); filled += k; return n; }, 'iii'));
  M._retro_set_input_poll(M.addFunction(() => {}, 'v')); M._retro_set_input_state(M.addFunction((port, dev, idx, id) => port ? 0 : dev === 1 && id < 16 ? (combo ? 0xc04 : keys) >> id & 1 : dev === 5 && idx < 2 && id < 2 ? sticks[idx * 2 + id] : 0, 'iiiii'));
  M._retro_init();
  const g = M._malloc(16); M.HEAPU32.set([cstr('/' + main), 0, 0, 0], g >> 2);
  if (!(M._retro_load_game(g) & 255)) throw Error('This disc could not be started. It may be incomplete or not a PS1 game.');
  M._retro_set_controller_port_device(0, 517); // DualShock: starts digital, and games that know it switch the sticks on
  const a = M._malloc(48); M._retro_get_system_av_info(a); const d = new DataView(M.HEAPU8.buffer); fps = d.getFloat64(a + 24, true) || 60; const rate = d.getFloat64(a + 32, true) || 44100;
  const p = M._retro_get_memory_data(0), n = M._retro_get_memory_size(0); if (sav && p) M.HEAPU8.set(sav.subarray(0, n), p);
  card = cardNow(); return { fps, rate, card };
}
function run(n) {
  const t = performance.now(); shot = null; filled = 0; sound = null; const old = spare.findIndex(b => b.byteLength === 65536); sound = new Int16Array(old < 0 ? 32768 : spare.splice(old, 1)[0]);
  for (let i = 0; i < n; i++) { grab = i === n - 1; M._retro_run(); if (combo) combo--; if (lid && !--lid) call(0, 0); }
  const audio = sound;
  let saved = null; const now = performance.now();
  if (now - checked > 2000) { checked = now; const c = cardNow(); if (c && (!card || c.some((v, i) => v !== card[i]))) card = saved = c; }
  if (spare.length > 3) spare.length = 0;
  postMessage({ frame: shot, audio, filled, fps, card: saved, analog, ms: now - t, n }, [audio.buffer, ...(shot ? [shot.data] : [])]);
}
onmessage = async ({ data: m }) => {
  if (m.hello) { postMessage({ ready: 1 }); return; }
  try {
    if (m.run) { keys = m.keys; if (m.back) spare.push(...m.back); if (m.sticks) sticks = m.sticks; run(m.run); return; }
    let r = null;
    if (m.keep) r = await keep(m.keep);
    else if (m.open) r = await open(m.open);
    else if (m.save) { const n = M._retro_serialize_size(), p = M._malloc(n); try { if (!(M._retro_serialize(p, n) & 255)) throw Error('The game could not be saved right now.'); r = M.HEAPU8.slice(p, p + n); } finally { M._free(p); } }
    else if (m.load) { if (!(bytes(m.load, (p, n) => M._retro_unserialize(p, n)) & 255)) throw Error('That save state could not be loaded.'); }
    else if (m.swap !== undefined) { if (!tray || count < 2) throw Error('This game has only one disc.'); call(0, 1); if (!(call(3, slot(m.swap)) & 255)) throw Error('That disc could not be read.'); lid = m.now ? 0 : 45; if (m.now) call(0, 0); }
    else if (m.analog) combo = 8;
    else if (m.peek) { const p = M._retro_get_memory_data(2) + m.peek[0]; r = [...M.HEAPU8.slice(p, p + m.peek[1])]; }
    else if (m.probe) r = { images: tray && call(4), pad: [...M.HEAPU8.slice(M._retro_get_memory_data(2) + 0x180010, M._retro_get_memory_data(2) + 0x180019)], count: M.HEAPU32[(M._retro_get_memory_data(2) + 0x180000) >> 2], ram: M._retro_get_memory_size(2) };
    postMessage({ id: m.id, ok: r });
  } catch (e) { postMessage({ id: m.id, error: String(e?.message || e) }); }
};
