// Adapter that gives mGBA (Game Boy Color and Advance) the same shape as the GB class in core.js.
const Advance = (() => {
  let mod = null, live = null, audio = 0;
  const script = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(Error('The Color and Advance engine could not be loaded. Check your connection.')); document.head.append(s); });
  async function load() {
    if (mod) return;
    await Promise.all([script('mgba.js'), script('mgba-wasm.js')]);
    const wasmBinary = Uint8Array.from(atob(MGBA_WASM), c => c.charCodeAt(0));
    try { mod = await new Promise((ok, no) => createMgbaModule({ instantiateWasm(imports, done) { WebAssembly.instantiate(wasmBinary, imports).then(r => done(r.instance), no); return {}; } }).then(ok, no)); } catch (e) { console.error(e); throw Error('This browser would not start the Color and Advance engine.'); }
    mod._mgbawasm_init(); mod._mgbawasm_set_log_level(0); audio = mod._malloc(4096 * 4);
  }
  const give = b => { const p = mod._malloc(b.length); if (!p) throw Error('Not enough memory for that game.'); mod.HEAPU8.set(b, p); return p; };

  class Player {
    constructor(rate) { this.rate = rate; this.left = new Float32Array(16384); this.right = new Float32Array(16384); this.count = 0; this.total = 0; this.owed = 0; this.keys = 0; this.phase = 0; this.sumL = this.sumR = this.preL = this.preR = 0; this.checked = 0; this.lastSav = null; }
    // cycles are in 4.19 MHz Game Boy units; both machines draw a frame every 70224 of them
    run(cycles) { this.owed += cycles; this.total += cycles; while (this.owed >= 70224) { this.owed -= 70224; mod._mgbawasm_run_frame(); this.drain(); } return 0; }
    drain() {
      const step = this.rate / mod._mgbawasm_sample_rate();
      for (;;) {
        const n = mod._mgbawasm_read_audio(audio, 4096); if (n <= 0) return;
        const h = mod.HEAP16, at = audio >> 1;
        for (let i = 0; i < n; i++) {
          const l = h[at + i * 2] / 32768, r = h[at + i * 2 + 1] / 32768;
          if (step >= 1) { // stretch: interpolate between source samples
            while (this.phase < 1) { this.out(this.preL + (l - this.preL) * this.phase, this.preR + (r - this.preR) * this.phase); this.phase += 1 / step; }
            this.phase -= 1; this.preL = l; this.preR = r;
          } else { // shrink: average source samples
            const room = 1 - this.phase, use = Math.min(step, room); this.sumL += l * use; this.sumR += r * use; this.phase += use;
            if (this.phase > 0.999999) { this.out(this.sumL, this.sumR); const rest = step - use; this.sumL = l * rest; this.sumR = r * rest; this.phase = rest; }
          }
        }
        if (n < 4096) return;
      }
    }
    out(l, r) { if (this.count < 16384) { this.left[this.count] = l; this.right[this.count++] = r; } }
    press(m) { this.keys = m; mod._mgbawasm_set_keys(m >> 4 & 15 | (m & 15) << 4 | m & 0x300); }
    pixels() { const w = mod._mgbawasm_video_width(), h = mod._mgbawasm_video_height(), p = mod._mgbawasm_video_ptr(); return { w, h, data: p && w > 0 ? mod.HEAPU8.subarray(p, p + w * h * 4) : null }; }
    dumpSav() { const n = mod._mgbawasm_sram_save(), p = n && mod._mgbawasm_sram_ptr(); return p ? mod.HEAPU8.slice(p, p + n) : null; }
    // mGBA has no "save changed" signal, so compare a copy every two seconds
    get saveDirty() {
      const now = Date.now(); if (now - this.checked < 2000) return false; this.checked = now;
      const s = this.dumpSav(), o = this.lastSav; this.lastSav = s; return !!(s && o && (s.length !== o.length || s.some((v, i) => v !== o[i])) || (s && !o));
    }
    set saveDirty(v) {}
    saveState() { const p = mod._malloc(mod._mgbawasm_state_size()); try { if (!mod._mgbawasm_state_save(p)) throw Error('The game could not be saved right now.'); return { mgba: mod.HEAPU8.slice(p, p + mod._mgbawasm_state_size()) }; } finally { mod._free(p); } }
    loadState(s) { if (!s?.mgba) throw Error('That save state is from another version.'); if (s.mgba.length !== mod._mgbawasm_state_size()) throw Error('That save state is from another version.'); const p = give(s.mgba); try { if (!mod._mgbawasm_state_load(p)) throw Error('That save state could not be loaded.'); } finally { mod._free(p); } this.count = 0; this.press(0); }
  }
  return {
    get ready() { return !!mod; },
    async open(rom, sav, rate, k) {
      await load();
      const p = give(rom); let ok; try { ok = mod._mgbawasm_load(p, rom.length, 0, 0, k.kind === 'gba' ? 0 : 1, 0, 1); } finally { mod._free(p); }
      if (!ok) throw Error('That game file could not be started.');
      if (sav?.length) { const q = give(sav); mod._mgbawasm_sram_load(q, sav.length); mod._free(q); }
      mod._mgbawasm_set_idle_optimization?.(1); mod._mgbawasm_set_allow_opposing_directions?.(0);
      return live = new Player(rate);
    },
  };
})();
