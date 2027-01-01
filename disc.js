// Adapter that gives the PS1 worker the same shape as the other engines. The worker answers a moment later, so this side keeps the latest picture and memory card.
const Disc = (() => {
  let worker = null;
  const EXT = /\.(chd|cue|bin|img|iso|pbp)$/i;
  // retropad bit for each Dotbox bit: right left up down cross circle select start R1 L1 square triangle R2 L2 L3 R3
  const PAD = [7, 6, 4, 5, 0, 8, 2, 3, 11, 10, 1, 9, 13, 12, 14, 15];
  async function spawn(aside) {
    if (worker && !aside) worker.terminate(); let made;
    const start = src => new Promise((ok, no) => { const w = new Worker(src); let live = 0; w.onmessage = e => { if (e.data.ready) { live = 1; ok(w); } }; w.onerror = e => { e.preventDefault?.(); w.terminate(); no(Error('worker')); }; w.postMessage({ hello: 1 }); setTimeout(() => { if (live) return; w.terminate(); no(Error('worker')); }, 30000); });
    try { made = await start('psx-worker.js'); }
    catch { // some browsers will not load worker files here, so join them into one
      try { const t = await Promise.all(['psx-engine.js', 'psx-wasm.js', 'psx-worker.js'].map(f => fetch(f).then(r => { if (!r.ok) throw 0; return r.text(); }))); made = await start(URL.createObjectURL(new Blob([t.join('\n')], { type: 'text/javascript' }))); }
      catch { throw Error('The PS1 engine could not be loaded in this browser.'); }
    }
    if (!aside) worker = made; return made;
  }
  class Player {
    constructor(w, rate) {
      this.w = w; this.rate = rate; this.left = new Float32Array(16384); this.right = new Float32Array(16384); this.count = 0; this.total = 0; this.keys = 0; this.owed = 0; this.busy = 0; this.fps = 60; this.src = 44100;
      this.pic = { w: 320, h: 240, data: null }; this.card = null; this.saveDirty = false; this.phase = 0; this.pl = this.pr = 0; this.next = 1; this.wait = new Map(); this.aspect = 4 / 3; this.slow = 0; this.failed = null; this.back = []; this.sticks = [0, 0, 0, 0]; this.analog = false;
      w.onmessage = ({ data: m }) => { if (m.id) { const p = this.wait.get(m.id); this.wait.delete(m.id); if (p) m.error ? p[1](Error(m.error)) : p[0](m.ok); } else if (m.error) this.failed = m.error; else if (m.audio) this.got(m); };
      w.onerror = e => { this.failed = 'The PS1 engine stopped.'; for (const p of this.wait.values()) p[1](Error(this.failed)); this.wait.clear(); };
    }
    ask(m, ms = 10000) { const id = this.next++; return new Promise((ok, no) => { const t = setTimeout(() => { this.wait.delete(id); no(Error('The PS1 engine did not answer. Close Dotbox and open it again.')); }, ms); this.wait.set(id, [v => { clearTimeout(t); ok(v); }, e => { clearTimeout(t); no(e); }]); this.w.postMessage({ id, ...m }); }); }
    got(m) {
      this.busy = 0; this.fps = m.fps; this.analog = m.analog; this.slow += ((m.ms / m.n > 1000 / m.fps ? 1 : 0) - this.slow) * .02;
      if (m.frame && this.pic.data) this.back.push(this.pic.data.buffer); this.back.push(m.audio.buffer);
      if (m.frame) this.pic = { w: m.frame.w, h: m.frame.h, data: new Uint8ClampedArray(m.frame.data) };
      if (m.card) { this.card = m.card; this.saveDirty = true; }
      const a = m.audio, step = this.src / this.rate; // interpolate 44.1 kHz to the device rate
      for (let i = 0; i < m.filled; i += 2) { const l = a[i] / 32768, r = a[i + 1] / 32768; while (this.phase < 1) { if (this.count < 16384) { this.left[this.count] = this.pl + (l - this.pl) * this.phase; this.right[this.count++] = this.pr + (r - this.pr) * this.phase; } this.phase += step; } this.phase -= 1; this.pl = l; this.pr = r; }
    }
    // cycles are in 4.19 MHz Game Boy units. If the device cannot keep up, time is dropped rather than queued.
    run(cycles) { if (this.failed) { const e = this.failed; this.failed = null; throw Error(e); } this.total += cycles; this.owed += cycles / 4194304 * this.fps; if (this.busy || this.owed < 1) { this.owed = Math.min(this.owed, 6); return 0; } const n = Math.min(4, Math.floor(this.owed)); this.owed = Math.min(this.owed - n, 4); this.busy = 1; let k = 0; PAD.forEach((b, i) => { if (this.keys >> i & 1) k |= 1 << b; }); const back = this.back; this.back = []; this.w.postMessage({ run: n, keys: k, sticks: this.sticks, back }, back); return 0; }
    press(m) { this.keys = m; }
    pixels() { return this.pic; }
    toggleSticks() { return this.ask({ analog: 1 }); }
    dumpSav() { return this.card && this.card.slice(); }
    async saveState() { return { psx: await this.ask({ save: 1 }), disc: this.disc }; }
    async swap(n, now) { await this.ask({ swap: n, now }); this.disc = n; }
    async loadState(s) { if (!s?.psx) throw Error('That save state is from another version.'); if (s.disc !== undefined && s.disc !== this.disc) await this.swap(s.disc, 1); await this.ask({ load: s.psx }); this.count = 0; }
    close() { this.w.terminate(); if (worker === this.w) worker = null; }
  }
  // ---------- turning picked files into discs ----------
  const base = n => n.replace(/^.*[\\/]/, ''), stem = n => base(n).replace(/\.[^.]+$/, ''), lower = s => s.toLowerCase();
  async function group(files) {
    const cues = files.filter(f => /\.cue$/i.test(f.name)), used = new Set(cues), discs = [], bad = [];
    const parts = files.filter(f => !cues.includes(f));
    for (const c of cues) {
      let text = await c.text(); const refs = [...text.matchAll(/FILE\s+(?:"([^"]+)"|(\S+))/gi)].map(m => m[1] || m[2]), found = [];
      for (const r of refs) { const f = parts.find(p => lower(p.name) === lower(base(r))) || (refs.length === 1 && (parts.find(p => lower(stem(p.name)) === lower(stem(c.name))) || (parts.length === 1 && cues.length === 1 && parts[0]))); if (f) found.push([r, f]); }
      if (!refs.length || found.length < refs.length) { bad.push(c.name + ': pick its .bin file' + (refs.length > 1 ? 's' : '') + ' at the same time.'); parts.filter(p => refs.some(r => lower(base(r)) === lower(p.name))).forEach(p => used.add(p)); continue; }
      found.forEach(([r, f], i) => { text = text.replace(r, 'track' + i + '.bin'); used.add(f); });
      discs.push({ name: stem(c.name), main: 'disc.cue', files: [{ name: 'disc.cue', blob: new Blob([text]) }, ...found.map(([, f], i) => ({ name: 'track' + i + '.bin', blob: f }))] });
    }
    for (const f of parts) {
      if (used.has(f)) continue; const ext = lower(f.name.match(EXT)[1]), h = new Uint8Array(await f.slice(0, 40000).arrayBuffer()), raw = h[0] === 0 && h[1] === 255 && h[10] === 255 && h[11] === 0;
      const cd = o => String.fromCharCode(...h.subarray(o, o + 5)) === 'CD001';
      if (ext === 'chd') { if (String.fromCharCode(...h.subarray(0, 8)) !== 'MComprHD') { bad.push(f.name + ' is not a valid .chd file.'); continue; } discs.push({ name: stem(f.name), main: 'disc.chd', files: [{ name: 'disc.chd', blob: f }] }); }
      else if (ext === 'pbp') discs.push({ name: stem(f.name), main: 'disc.pbp', files: [{ name: 'disc.pbp', blob: f }] });
      else if (raw) discs.push({ name: stem(f.name), main: 'disc.cue', files: [{ name: 'disc.cue', blob: new Blob(['FILE "track0.bin" BINARY\n  TRACK 01 MODE' + (h[15] === 1 ? 1 : 2) + '/2352\n    INDEX 01 00:00:00\n']) }, { name: 'track0.bin', blob: f }] });
      else if (cd(32769)) discs.push({ name: stem(f.name), main: 'disc.iso', files: [{ name: 'disc.iso', blob: f }] });
      else bad.push(f.name + ' does not look like a PS1 disc.');
    }
    for (const d of discs) { // identify by size and samples, since hashing a whole disc is slow
      const big = d.files.reduce((a, b) => b.blob.size > a.blob.size ? b : a).blob; let h = 0x811c9dc5; for (const at of [0, 40000, big.size >> 1]) for (const v of new Uint8Array(await big.slice(at, at + 65536).arrayBuffer())) h = Math.imul(h ^ v, 0x01000193);
      d.size = d.files.reduce((a, b) => a + b.blob.size, 0); d.id = 'psx-' + d.size + '-' + (h >>> 0).toString(16); d.name = d.name.replace(/_+/g, ' ').trim();
    }
    return { discs, bad };
  }
  return {
    is: n => EXT.test(n), group,
    // a game's discs in order; older single-disc records have no list
    list: rom => rom.discs || [{ no: 1, main: rom.main, disc: rom.disc, files: rom.files }],
    // "Name (Disc 2)" -> the name without it, and 2
    part(name) { const m = /[\s_-]*[([]?\s*\b(?:disc|disk|cd)[\s_-]*([1-9])(?:\s*of\s*\d)?\s*[)\]]?/i.exec(name); return m ? { base: (name.slice(0, m.index) + name.slice(m.index + m[0].length)).trim(), no: +m[1] } : { base: name, no: 0 }; },
    async open(rom, sav, rate, at = 0) { const w = await spawn(), p = new Player(w, rate); try { const o = await p.ask({ open: { discs: this.list(rom), sav, at } }, 60000); p.disc = at; p.fps = o.fps; p.src = o.rate; p.card = o.card; } catch (e) { p.close(); throw e; } return p; },
    // copy a disc into the private file system; null means this browser cannot, and the caller stores it the old way
    async keep(id, main, files, tell) {
      if (!navigator.storage?.getDirectory) return null;
      const w = await spawn(true);
      try { await new Promise((ok, no) => { let t; const arm = () => { clearTimeout(t); t = setTimeout(() => no(Error('slow')), 60000); }; arm(); w.onerror = () => no(Error('worker')); w.onmessage = ({ data: m }) => { arm(); if (m.progress) tell(m.progress); else if (m.error) no(Error(m.error)); else if (m.id) { clearTimeout(t); ok(); } }; w.postMessage({ id: 1, keep: { id, files } }); }); }
      catch (e) { console.warn('disc store', e); await this.drop(id); return null; } finally { w.terminate(); }
      return { main, disc: id, files: files.map(f => ({ name: f.name, size: f.blob.size })) };
    },
    async drop(id) { try { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('discs')).removeEntry(id, { recursive: true }); } catch {} },
    stop() { if (worker) { worker.terminate(); worker = null; } },
  };
})();
