// Dotbox core: a monochrome Game Boy (DMG) emulator with no DOM in it, so it also runs under Node.
// Usage: const gb = new GB(romBytes, savBytes, sampleRate); gb.run(cycles); read gb.front, gb.left/right/count.
const RAM_SIZES = [0, 0x800, 0x2000, 0x8000, 0x20000, 0x10000];
const DUTY = [0b10000000, 0b10000001, 0b11100001, 0b01111110];
const NOISE_DIV = [8, 16, 32, 48, 64, 80, 96, 112];
const APU_MASK = [0x80, 0x3f, 0, 0xff, 0xbf, 0xff, 0x3f, 0, 0xff, 0xbf, 0x7f, 0xff, 0x9f, 0xff, 0xbf, 0xff, 0xff, 0, 0, 0xbf, 0, 0, 0x70];
const Z = 0x80, N = 0x40, HF = 0x20, CF = 0x10;

class GB {
  constructor(rom, sav, rate = 48000) {
    if (rom.length < 0x8000) throw new Error('That file is too small to be a Game Boy game.');
    if (rom[0x143] === 0xc0) throw new Error('That game only runs on Game Boy Color, which this emulator does not support.');
    const t = rom[0x147];
    this.mbc = t === 0 || t === 8 || t === 9 ? 0 : t <= 3 ? 1 : t === 5 || t === 6 ? 2 : t >= 0x0f && t <= 0x13 ? 3 : t >= 0x19 && t <= 0x1e ? 5 : -1;
    if (this.mbc < 0) throw new Error('That cartridge type (0x' + t.toString(16) + ') is not supported.');
    this.battery = [3, 6, 9, 0x0f, 0x10, 0x13, 0x1b, 0x1e].includes(t);
    this.hasClock = t === 0x0f || t === 0x10;
    this.rumble = t >= 0x1c;
    this.rom = rom;
    this.banks = Math.max(2, rom.length >> 14);
    this.cram = new Uint8Array(this.mbc === 2 ? 512 : RAM_SIZES[rom[0x149]] || 0);
    // clock: rtcBase is the wall time (ms) at which the counter read zero
    this.rtcBase = Date.now(); this.rtcHalt = 0; this.rtcStop = 0; this.rtcCarry = 0; this.rtcReg = new Uint8Array(5); this.latch = 1;
    if (sav) this.loadSav(sav);
    this.saveDirty = false;
    this.rate = rate;
    this.fb = new Uint8Array(23040); this.front = new Uint8Array(23040);
    this.left = new Float32Array(16384); this.right = new Float32Array(16384); this.count = 0;
    this.keys = 0; // bit set = pressed: right left up down A B select start
    this.reset();
  }

  reset() {
    // register file in opcode order B C D E H L F A (slot 6 is F, since operand 6 means [HL])
    this.r = new Uint8Array([0x00, 0x13, 0x00, 0xd8, 0x01, 0x4d, 0xb0, 0x01]);
    this.pc = 0x100; this.sp = 0xfffe; this.ime = 0; this.ei = 0; this.halt = 0; this.haltBug = 0;
    this.vram = new Uint8Array(0x2000); this.wram = new Uint8Array(0x2000); this.oam = new Uint8Array(0xa0); this.hram = new Uint8Array(0x7f);
    this.ie = 0; this.if = 1; this.joyp = 0x30; this.sb = 0; this.sc = 0; this.serial = 0;
    this.div = 0xabcc; this.tima = 0; this.tma = 0; this.tac = 0; this.ovf = 0;
    this.romLo = 0; this.romHi = 1; this.ramOn = 0; this.ramBank = 0; this.b1 = 1; this.b2 = 0; this.mode1 = 0;
    this.lcdc = 0x91; this.stat = 0; this.scy = 0; this.scx = 0; this.ly = 0; this.lyc = 0; this.bgp = 0xfc; this.obp0 = 0xff; this.obp1 = 0xff; this.wy = 0; this.wx = 0; this.dma = 0xff;
    this.line = 0; this.dot = 0; this.mode = 2; this.statLine = 0; this.winLine = 0; this.m3 = 252; this.fresh = 0;
    this.total = 0;
    this.apuReset();
  }

  // ---------- time ----------
  tick() {
    this.total += 4;
    if (this.ovf) { this.ovf = 0; this.tima = this.tma; this.if |= 4; }
    const old = this.div, now = this.div = (old + 4) & 0xffff, fell = old & ~now;
    if (this.tac & 4 && fell & [512, 8, 32, 128][this.tac & 3]) this.incTima();
    if (fell & 4096) { this.apuRun(); this.apuSeq(); }
    if (this.serial && (this.serial -= 4) <= 0) { this.serial = 0; this.sb = 0xff; this.sc &= 0x7f; this.if |= 8; }
    this.apuOwed += 4;
    if (this.lcdc & 0x80) {
      const d = this.dot += 4;
      if (this.line < 144) {
        if (d === 80) { this.mode = 3; this.m3 = this.mode3End(); this.statCheck(); }
        else if (this.mode === 3 && d >= this.m3) { this.mode = 0; this.drawLine(); this.statCheck(); }
        else if (d === 456) this.nextLine();
      } else if (d === 456) this.nextLine();
      else if (this.line === 153 && d === 4) { this.ly = 0; this.statCheck(); }
    }
  }
  incTima() { if (++this.tima > 255) { this.tima = 0; this.ovf = 1; } }
  nextLine() {
    this.dot = 0;
    if (++this.line === 154) { this.line = 0; this.winLine = 0; }
    this.ly = this.line;
    if (this.line === 144) {
      this.mode = 1; this.if |= 1;
      if (this.stat & 0x20 && !this.statLine) this.if |= 2;
      if (this.fresh) this.fresh = 0; else { const f = this.front; this.front = this.fb; this.fb = f; }
    } else if (this.line < 144) this.mode = 2;
    this.statCheck();
  }
  statCheck() {
    const s = this.stat, on = this.lcdc & 0x80 && ((s & 0x40 && this.ly === this.lyc) || (s & 8 && this.mode === 0) || (s & 16 && this.mode === 1) || (s & 32 && this.mode === 2)) ? 1 : 0;
    if (on && !this.statLine) this.if |= 2;
    this.statLine = on;
  }
  mode3End() { // sprites and fine scroll stretch the drawing period
    let n = 252 + (this.scx & 7);
    if (this.lcdc & 2) { const h = this.lcdc & 4 ? 16 : 8; let c = 0; for (let i = 0; i < 160 && c < 10; i += 4) { const y = this.line - this.oam[i] + 16; if (y >= 0 && y < h) c++; } n += c * 6; }
    return n;
  }

  drawLine() {
    const y = this.line, out = this.fb, o = y * 160, v = this.vram, L = this.lcdc, raw = this.raw ||= new Uint8Array(160);
    if (L & 1) {
      const signed = !(L & 16), row = (y + this.scy) & 255, map = (L & 8 ? 0x1c00 : 0x1800) + ((row >> 3) << 5);
      const winOn = L & 32 && y >= this.wy && this.wx < 167, wx = winOn ? this.wx - 7 : 999;
      let lo = 0, hi = 0, last = -1;
      const pal = this.bgp;
      const tile = (m, r) => { let t = v[m]; if (signed) t = 256 + (t << 24 >> 24); const p = (t << 4) + (r << 1); lo = v[p]; hi = v[p + 1]; };
      for (let x = 0; x < 160; x++) {
        let px, m, r;
        if (x >= wx) { px = x - wx; m = (L & 64 ? 0x1c00 : 0x1800) + ((this.winLine >> 3) << 5) + (px >> 3); r = this.winLine & 7; }
        else { px = (x + this.scx) & 255; m = map + (px >> 3); r = row & 7; }
        const key = m * 8 + r; if (key !== last) { tile(m, r); last = key; }
        const b = 7 - (px & 7), c = (lo >> b & 1) | (hi >> b & 1) << 1;
        raw[x] = c; out[o + x] = pal >> (c << 1) & 3;
      }
      if (winOn) this.winLine++;
    } else { raw.fill(0); out.fill(0, o, o + 160); }
    if (L & 2) {
      const h = L & 4 ? 16 : 8, m = this.oam, list = [];
      for (let i = 0; i < 160 && list.length < 10; i += 4) { const r = y - m[i] + 16; if (r >= 0 && r < h) list.push(i); }
      list.sort((a, b) => m[b + 1] - m[a + 1] || b - a); // lowest priority first
      for (const i of list) {
        const sx = m[i + 1] - 8, at = m[i + 3]; let r = y - m[i] + 16, t = m[i + 2];
        if (at & 0x40) r = h - 1 - r;
        if (h === 16) t &= 0xfe;
        const p = (t << 4) + (r << 1), lo = v[p], hi = v[p + 1], pal = at & 16 ? this.obp1 : this.obp0, base = at & 16 ? 8 : 4;
        for (let k = 0; k < 8; k++) {
          const x = sx + k; if (x < 0 || x > 159) continue;
          const b = at & 0x20 ? k : 7 - k, c = (lo >> b & 1) | (hi >> b & 1) << 1;
          if (c) { if (at & 0x80 && raw[x]) out[o + x] = this.bgp >> (raw[x] << 1) & 3; else out[o + x] = base + (pal >> (c << 1) & 3); }
        }
      }
    }
  }

  // ---------- memory ----------
  peek(a) {
    if (a < 0x4000) return this.rom[(this.romLo << 14) + a] ?? 0xff;
    if (a < 0x8000) return this.rom[(this.romHi << 14) + a - 0x4000] ?? 0xff;
    if (a < 0xa000) return this.vram[a - 0x8000];
    if (a < 0xc000) return this.cartRead(a - 0xa000);
    if (a < 0xfe00) return this.wram[a & 0x1fff];
    if (a < 0xfea0) return this.oam[a - 0xfe00];
    if (a < 0xff00) return 0xff;
    if (a >= 0xff80) return a === 0xffff ? this.ie : this.hram[a - 0xff80];
    return this.ioRead(a & 0xff);
  }
  poke(a, v) {
    if (a < 0x8000) this.cartCtl(a, v);
    else if (a < 0xa000) this.vram[a - 0x8000] = v;
    else if (a < 0xc000) this.cartWrite(a - 0xa000, v);
    else if (a < 0xfe00) this.wram[a & 0x1fff] = v;
    else if (a < 0xfea0) this.oam[a - 0xfe00] = v;
    else if (a < 0xff00) return;
    else if (a === 0xffff) this.ie = v;
    else if (a >= 0xff80) this.hram[a - 0xff80] = v;
    else this.ioWrite(a & 0xff, v);
  }
  ioRead(p) {
    if (p >= 0x10 && p < 0x40) { this.apuRun(); return this.apuRead(p - 0x10); }
    switch (p) {
      case 0x00: { let k = 0; if (!(this.joyp & 16)) k |= this.keys & 15; if (!(this.joyp & 32)) k |= this.keys >> 4; return 0xc0 | this.joyp | (~k & 15); }
      case 0x01: return this.sb;
      case 0x02: return this.sc | 0x7e;
      case 0x04: return this.div >> 8;
      case 0x05: return this.tima;
      case 0x06: return this.tma;
      case 0x07: return this.tac | 0xf8;
      case 0x0f: return this.if | 0xe0;
      case 0x40: return this.lcdc;
      case 0x41: return 0x80 | this.stat | (this.ly === this.lyc ? 4 : 0) | (this.lcdc & 0x80 ? this.mode : 0);
      case 0x42: return this.scy;
      case 0x43: return this.scx;
      case 0x44: return this.ly;
      case 0x45: return this.lyc;
      case 0x46: return this.dma;
      case 0x47: return this.bgp;
      case 0x48: return this.obp0;
      case 0x49: return this.obp1;
      case 0x4a: return this.wy;
      case 0x4b: return this.wx;
    }
    return 0xff;
  }
  ioWrite(p, v) {
    if (p >= 0x10 && p < 0x40) { this.apuRun(); this.apuWrite(p - 0x10, v); return; }
    switch (p) {
      case 0x00: this.joyp = v & 0x30; break;
      case 0x01: this.sb = v; break;
      case 0x02: this.sc = v & 0x81; this.serial = v === 0x81 || (v & 0x81) === 0x81 ? 4096 : 0; break;
      case 0x04: {
        const o = this.div; this.div = 0;
        if (this.tac & 4 && o & [512, 8, 32, 128][this.tac & 3]) this.incTima();
        if (o & 4096) { this.apuRun(); this.apuSeq(); }
        break;
      }
      case 0x05: this.tima = v; this.ovf = 0; break;
      case 0x06: this.tma = v; break;
      case 0x07: {
        const bit = t => t & 4 && this.div & [512, 8, 32, 128][t & 3], was = bit(this.tac);
        this.tac = v & 7; if (was && !bit(this.tac)) this.incTima(); break;
      }
      case 0x0f: this.if = v & 31; break;
      case 0x40: {
        const was = this.lcdc & 0x80; this.lcdc = v;
        if (was && !(v & 0x80)) { this.line = this.ly = 0; this.dot = 0; this.mode = 0; this.winLine = 0; this.statLine = 0; this.front.fill(0); }
        else if (!was && v & 0x80) { this.dot = 0; this.mode = 2; this.fresh = 1; this.statCheck(); }
        break;
      }
      case 0x41: this.stat = v & 0x78; this.statCheck(); break;
      case 0x42: this.scy = v; break;
      case 0x43: this.scx = v; break;
      case 0x45: this.lyc = v; this.statCheck(); break;
      case 0x46: { this.dma = v; const s = (v >= 0xe0 ? v - 0x20 : v) << 8; for (let i = 0; i < 160; i++) this.oam[i] = this.peek(s + i); break; }
      case 0x47: this.bgp = v; break;
      case 0x48: this.obp0 = v; break;
      case 0x49: this.obp1 = v; break;
      case 0x4a: this.wy = v; break;
      case 0x4b: this.wx = v; break;
    }
  }

  // ---------- cartridge ----------
  cartCtl(a, v) {
    const m = this.mbc, wrap = b => b % this.banks;
    if (m === 1) {
      if (a < 0x2000) this.ramOn = (v & 15) === 10 ? 1 : 0;
      else if (a < 0x4000) this.b1 = v & 31 || 1;
      else if (a < 0x6000) this.b2 = v & 3;
      else this.mode1 = v & 1;
      this.romHi = wrap(this.b2 << 5 | this.b1); this.romLo = this.mode1 ? wrap(this.b2 << 5) : 0; this.ramBank = this.mode1 ? this.b2 : 0;
    } else if (m === 2) {
      if (a < 0x4000) { if (a & 0x100) this.romHi = wrap(v & 15 || 1); else this.ramOn = (v & 15) === 10 ? 1 : 0; }
    } else if (m === 3) {
      if (a < 0x2000) this.ramOn = (v & 15) === 10 ? 1 : 0;
      else if (a < 0x4000) this.romHi = wrap(v || 1);
      else if (a < 0x6000) this.ramBank = v;
      else { if (!this.latch && v === 1) this.rtcLatch(); this.latch = v; }
    } else if (m === 5) {
      if (a < 0x2000) this.ramOn = (v & 15) === 10 ? 1 : 0;
      else if (a < 0x3000) { this.b1 = v; this.romHi = wrap(this.b2 << 8 | v); }
      else if (a < 0x4000) { this.b2 = v & 1; this.romHi = wrap(this.b2 << 8 | this.b1); }
      else if (a < 0x6000) this.ramBank = this.rumble ? v & 7 : v & 15;
    }
  }
  cartRead(a) {
    if (this.mbc === 2) return this.ramOn ? this.cram[a & 511] | 0xf0 : 0xff;
    if (this.mbc && !this.ramOn) return 0xff;
    if (this.mbc === 3 && this.ramBank >= 8) return this.hasClock && this.ramBank <= 12 ? this.rtcReg[this.ramBank - 8] : 0xff;
    return this.cram.length ? this.cram[((this.ramBank << 13) + a) % this.cram.length] : 0xff;
  }
  cartWrite(a, v) {
    if (this.mbc && !this.ramOn) return;
    if (this.mbc === 3 && this.ramBank >= 8) { if (this.hasClock && this.ramBank <= 12) this.rtcSet(this.ramBank - 8, v); return; }
    if (!this.cram.length) return;
    const i = this.mbc === 2 ? a & 511 : ((this.ramBank << 13) + a) % this.cram.length;
    if (this.mbc === 2) v &= 15;
    if (this.cram[i] !== v) { this.cram[i] = v; this.saveDirty = true; }
  }
  rtcSecs() { return Math.max(0, Math.floor(((this.rtcHalt ? this.rtcStop : Date.now()) - this.rtcBase) / 1000)); }
  rtcLatch() {
    let s = this.rtcSecs(), d = Math.floor(s / 86400);
    if (d > 511) { this.rtcCarry = 1; const over = d - d % 512; this.rtcBase += over * 86400000; d %= 512; s -= over * 86400; }
    this.rtcReg.set([s % 60, Math.floor(s / 60) % 60, Math.floor(s / 3600) % 24, d & 255, d >> 8 | this.rtcHalt << 6 | this.rtcCarry << 7]);
  }
  rtcSet(i, v) {
    const keep = this.rtcReg.slice(); this.rtcLatch(); const t = this.rtcReg.slice(); this.rtcReg.set(keep); this.rtcReg[i] = v; t[i] = v;
    const now = Date.now(); this.rtcHalt = t[4] >> 6 & 1; this.rtcCarry = t[4] >> 7; if (this.rtcHalt) this.rtcStop = now;
    this.rtcBase = now - (t[0] + t[1] * 60 + t[2] * 3600 + (t[3] | (t[4] & 1) << 8) * 86400) * 1000; this.saveDirty = true;
  }
  // .sav files: the RAM, then the 48-byte clock footer other emulators use
  dumpSav() {
    if (!this.hasClock) return this.cram.slice();
    const keep = this.rtcReg.slice(), n = this.cram.length, o = new Uint8Array(n + 48), d = new DataView(o.buffer);
    o.set(this.cram); this.rtcLatch();
    for (let i = 0; i < 5; i++) { d.setUint32(n + i * 4, this.rtcReg[i], true); d.setUint32(n + 20 + i * 4, keep[i], true); }
    d.setBigUint64(n + 40, BigInt(Math.floor(Date.now() / 1000)), true); this.rtcReg.set(keep); return o;
  }
  loadSav(s) {
    const n = this.cram.length; this.cram.set(s.subarray(0, n));
    if (this.hasClock && s.length >= n + 44) {
      const d = new DataView(s.buffer, s.byteOffset), g = i => d.getUint32(n + i * 4, true), at = d.getUint32(n + 40, true) * 1000;
      for (let i = 0; i < 5; i++) this.rtcReg[i] = g(5 + i);
      this.rtcHalt = g(4) >> 6 & 1; this.rtcCarry = g(4) >> 7 & 1; this.rtcStop = at;
      this.rtcBase = at - (g(0) + g(1) * 60 + g(2) * 3600 + (g(3) & 255 | (g(4) & 1) << 8) * 86400) * 1000;
    }
  }

  // ---------- CPU ----------
  rd(a) { this.tick(); return this.peek(a); }
  wr(a, v) { this.tick(); this.poke(a, v); }
  imm() { const v = this.rd(this.pc); this.pc = (this.pc + 1) & 0xffff; return v; }
  imm16() { const l = this.imm(); return l | this.imm() << 8; }
  get hl() { return this.r[4] << 8 | this.r[5]; }
  pair(p) { return p === 3 ? this.sp : this.r[p * 2] << 8 | this.r[p * 2 + 1]; }
  setPair(p, v) { v &= 0xffff; if (p === 3) this.sp = v; else { this.r[p * 2] = v >> 8; this.r[p * 2 + 1] = v; } }
  get(i) { return i === 6 ? this.rd(this.hl) : this.r[i]; }
  set(i, v) { if (i === 6) this.wr(this.hl, v & 255); else this.r[i] = v; }
  push(v) { this.sp = (this.sp - 1) & 0xffff; this.wr(this.sp, v >> 8); this.sp = (this.sp - 1) & 0xffff; this.wr(this.sp, v & 255); }
  pop() { const l = this.rd(this.sp); this.sp = (this.sp + 1) & 0xffff; const h = this.rd(this.sp); this.sp = (this.sp + 1) & 0xffff; return h << 8 | l; }
  cond(c) { const f = this.r[6]; return c === 0 ? !(f & Z) : c === 1 ? f & Z : c === 2 ? !(f & CF) : f & CF; }
  alu(op, v) {
    const r = this.r, a = r[7], c = r[6] >> 4 & 1; let x;
    switch (op) {
      case 0: case 1: { const k = op ? c : 0; x = a + v + k; r[7] = x; r[6] = (x & 255 ? 0 : Z) | ((a & 15) + (v & 15) + k > 15 ? HF : 0) | (x > 255 ? CF : 0); break; }
      case 2: case 3: case 7: { const k = op === 3 ? c : 0; x = a - v - k; if (op !== 7) r[7] = x; r[6] = N | (x & 255 ? 0 : Z) | ((a & 15) - (v & 15) - k < 0 ? HF : 0) | (x < 0 ? CF : 0); break; }
      case 4: r[7] = x = a & v; r[6] = (x ? 0 : Z) | HF; break;
      case 5: r[7] = x = a ^ v; r[6] = x ? 0 : Z; break;
      case 6: r[7] = x = a | v; r[6] = x ? 0 : Z; break;
    }
  }
  addSp() { const e = this.imm() << 24 >> 24, s = this.sp; this.r[6] = ((s & 15) + (e & 15) > 15 ? HF : 0) | ((s & 255) + (e & 255) > 255 ? CF : 0); return (s + e) & 0xffff; }
  rot(y, v) { // shared by CB rotates and shifts; returns the value and sets F
    const c = this.r[6] >> 4 & 1; let o, k;
    switch (y) {
      case 0: k = v >> 7; o = v << 1 | k; break;
      case 1: k = v & 1; o = v >> 1 | k << 7; break;
      case 2: k = v >> 7; o = v << 1 | c; break;
      case 3: k = v & 1; o = v >> 1 | c << 7; break;
      case 4: k = v >> 7; o = v << 1; break;
      case 5: k = v & 1; o = v >> 1 | v & 0x80; break;
      case 6: k = 0; o = v >> 4 | v << 4; break;
      default: k = v & 1; o = v >> 1;
    }
    o &= 255; this.r[6] = (o ? 0 : Z) | (k ? CF : 0); return o;
  }

  step() {
    if (this.halt) { this.tick(); if (!(this.if & this.ie & 31)) return; this.halt = 0; }
    if (this.ime && this.if & this.ie & 31) {
      this.ime = 0; this.ei = 0; this.tick(); this.tick(); this.push(this.pc); this.tick();
      const p = this.if & this.ie & 31, b = p & -p; this.if &= ~b; this.pc = p ? 0x40 + (31 - Math.clz32(b)) * 8 : 0; return;
    }
    const ei = this.ei, op = this.rd(this.pc);
    if (this.haltBug) this.haltBug = 0; else this.pc = (this.pc + 1) & 0xffff;
    this.exec(op);
    if (ei && this.ei) { this.ime = 1; this.ei = 0; }
  }
  exec(op) {
    const r = this.r, x = op >> 6, y = op >> 3 & 7, z = op & 7, p = y >> 1, q = y & 1;
    if (x === 1) {
      if (op === 0x76) { if (!this.ime && !this.ei && this.if & this.ie & 31) this.haltBug = 1; else this.halt = 1; }
      else this.set(y, this.get(z));
    } else if (x === 2) this.alu(y, this.get(z));
    else if (x === 0) switch (z) {
      case 0:
        if (y === 0) return;
        if (y === 1) { const a = this.imm16(); this.wr(a, this.sp & 255); this.wr((a + 1) & 0xffff, this.sp >> 8); return; }
        if (y === 2) { this.imm(); this.poke(0xff04, 0); return; }
        { const e = this.imm() << 24 >> 24; if (y === 3 || this.cond(y - 4)) { this.pc = (this.pc + e) & 0xffff; this.tick(); } } return;
      case 1:
        if (!q) this.setPair(p, this.imm16());
        else { const h = this.hl, v = this.pair(p), s = h + v; r[6] = r[6] & Z | ((h & 0xfff) + (v & 0xfff) > 0xfff ? HF : 0) | (s > 0xffff ? CF : 0); this.setPair(2, s); this.tick(); }
        return;
      case 2: {
        const a = p < 2 ? this.pair(p) : this.hl; if (p === 2) this.setPair(2, a + 1); else if (p === 3) this.setPair(2, a - 1);
        if (q) r[7] = this.rd(a); else this.wr(a, r[7]); return;
      }
      case 3: this.setPair(p, this.pair(p) + (q ? -1 : 1)); this.tick(); return;
      case 4: { const v = this.get(y), n = (v + 1) & 255; r[6] = r[6] & CF | (n ? 0 : Z) | ((v & 15) === 15 ? HF : 0); this.set(y, n); return; }
      case 5: { const v = this.get(y), n = (v - 1) & 255; r[6] = r[6] & CF | N | (n ? 0 : Z) | (v & 15 ? 0 : HF); this.set(y, n); return; }
      case 6: this.set(y, this.imm()); return;
      default:
        if (y < 4) { r[7] = this.rot(y, r[7]); r[6] &= CF; }
        else if (y === 4) {
          let a = r[7], f = r[6], k = f & CF, d = 0;
          if (f & HF || (!(f & N) && (a & 15) > 9)) d = 6;
          if (k || (!(f & N) && a > 0x99)) { d |= 0x60; k = CF; }
          a = (f & N ? a - d : a + d) & 255; r[7] = a; r[6] = f & N | k | (a ? 0 : Z);
        } else if (y === 5) { r[7] = ~r[7]; r[6] |= N | HF; }
        else if (y === 6) r[6] = r[6] & Z | CF;
        else r[6] = r[6] & Z | ~r[6] & CF;
    } else switch (z) {
      case 0:
        if (y < 4) { this.tick(); if (this.cond(y)) { this.pc = this.pop(); this.tick(); } }
        else if (y === 4) this.wr(0xff00 | this.imm(), r[7]);
        else if (y === 6) r[7] = this.rd(0xff00 | this.imm());
        else if (y === 5) { this.sp = this.addSp(); this.tick(); this.tick(); }
        else { this.setPair(2, this.addSp()); this.tick(); }
        return;
      case 1:
        if (!q) { const v = this.pop(); if (p === 3) { r[7] = v >> 8; r[6] = v & 0xf0; } else this.setPair(p, v); }
        else if (p === 0) { this.pc = this.pop(); this.tick(); }
        else if (p === 1) { this.pc = this.pop(); this.tick(); this.ime = 1; }
        else if (p === 2) this.pc = this.hl;
        else { this.sp = this.hl; this.tick(); }
        return;
      case 2:
        if (y < 4) { const a = this.imm16(); if (this.cond(y)) { this.pc = a; this.tick(); } }
        else if (y === 4) this.wr(0xff00 | r[1], r[7]);
        else if (y === 5) this.wr(this.imm16(), r[7]);
        else if (y === 6) r[7] = this.rd(0xff00 | r[1]);
        else r[7] = this.rd(this.imm16());
        return;
      case 3:
        if (y === 0) { this.pc = this.imm16(); this.tick(); }
        else if (y === 1) {
          const c = this.imm(), i = c & 7, b = c >> 3 & 7, v = this.get(i);
          if (c < 0x40) this.set(i, this.rot(b, v));
          else if (c < 0x80) r[6] = r[6] & CF | HF | (v >> b & 1 ? 0 : Z);
          else this.set(i, c < 0xc0 ? v & ~(1 << b) : v | 1 << b);
        } else if (y === 6) { this.ime = 0; this.ei = 0; }
        else if (y === 7) this.ei = 1;
        return;
      case 4: if (y < 4) { const a = this.imm16(); if (this.cond(y)) { this.tick(); this.push(this.pc); this.pc = a; } } return;
      case 5:
        if (!q) { this.tick(); this.push(p === 3 ? r[7] << 8 | r[6] : this.pair(p)); }
        else if (p === 0) { const a = this.imm16(); this.tick(); this.push(this.pc); this.pc = a; }
        return;
      case 6: this.alu(y, this.imm()); return;
      default: this.tick(); this.push(this.pc); this.pc = y * 8;
    }
  }
  run(cycles) { const end = this.total + cycles; while (this.total < end) this.step(); this.apuRun(); return this.total - end; }
  press(mask) { mask &= 255; if (mask & ~this.keys) this.if |= 16; this.keys = mask; }

  // ---------- sound ----------
  apuReset() {
    const ch = () => ({ on: 0, dac: 0, len: 0, lenOn: 0, vol: 0, env: 0, freq: 0, t: 0, pos: 0 });
    this.c1 = { ...ch(), sweep: 0, shadow: 0, sOn: 0, neg: 0 }; this.c2 = ch(); this.c3 = ch(); this.c4 = { ...ch(), lfsr: 0x7fff };
    this.areg = new Uint8Array(23); this.wave = new Uint8Array(16); this.seq = 0; this.apuOwed = 0; this.phase = 0; this.acc = [0, 0, 0, 0]; this.capL = 0; this.capR = 0;
    this.areg.set([0x80, 0xbf, 0xf3, 0xff, 0xbf, 0, 0x3f, 0, 0xff, 0xbf, 0x7f, 0xff, 0x9f, 0xff, 0xbf, 0, 0xff, 0, 0, 0xbf, 0x77, 0xf3, 0x80]);
  }
  apuRead(i) {
    if (i >= 0x20) return this.wave[i - 0x20];
    if (i > 0x16) return 0xff;
    if (i === 0x16) return this.areg[0x16] & 0x80 | 0x70 | this.c1.on | this.c2.on << 1 | this.c3.on << 2 | this.c4.on << 3;
    return this.areg[i] | APU_MASK[i];
  }
  apuWrite(i, v) {
    const R = this.areg;
    if (i >= 0x20) { this.wave[i - 0x20] = v; return; }
    if (i > 0x16) return;
    if (i === 0x16) {
      if (!(v & 0x80)) { R.fill(0); for (const c of [this.c1, this.c2, this.c3, this.c4]) { c.on = c.dac = c.lenOn = c.vol = c.freq = 0; } }
      else if (!(R[0x16] & 0x80)) this.seq = 0;
      R[0x16] = v & 0x80; return;
    }
    if (!(R[0x16] & 0x80)) { // powered off: only the length counters still take writes
      if (i === 1) this.c1.len = 64 - (v & 63); else if (i === 6) this.c2.len = 64 - (v & 63); else if (i === 0xb) this.c3.len = 256 - v; else if (i === 0x10) this.c4.len = 64 - (v & 63);
      return;
    }
    R[i] = v;
    const n = i / 5 | 0, k = i % 5, c = [this.c1, this.c2, this.c3, this.c4][n];
    if (!c) return;
    if (k === 0) { if (n === 2) { c.dac = v >> 7; if (!c.dac) c.on = 0; } else if (n === 0 && c.neg && !(v & 8)) c.on = 0; }
    else if (k === 1) c.len = n === 2 ? 256 - v : 64 - (v & 63);
    else if (k === 2) { if (n !== 2) { c.dac = v & 0xf8 ? 1 : 0; if (!c.dac) c.on = 0; } }
    else if (k === 3) { if (n < 3) c.freq = c.freq & 0x700 | v; }
    else {
      if (n < 3) c.freq = c.freq & 0xff | (v & 7) << 8;
      const max = n === 2 ? 256 : 64, was = c.lenOn, skip = this.seq & 1; c.lenOn = v >> 6 & 1;
      if (!was && c.lenOn && skip && c.len) { if (!--c.len && !(v & 0x80)) c.on = 0; }
      if (v & 0x80) {
        c.on = c.dac; if (!c.len) c.len = max - (c.lenOn && skip ? 1 : 0);
        if (n !== 2) { c.vol = R[n * 5 + 2] >> 4; c.env = R[n * 5 + 2] & 7 || 8; } else c.pos = 0;
        c.t = this.period(n);
        if (n === 3) c.lfsr = 0x7fff;
        if (n === 0) { c.shadow = c.freq; c.neg = 0; c.sweep = R[0] >> 4 & 7 || 8; c.sOn = R[0] & 0x77 ? 1 : 0; if (R[0] & 7) this.sweepCalc(); }
      }
    }
  }
  period(n) { const R = this.areg; return n < 2 ? (2048 - (n ? this.c2 : this.c1).freq) * 4 : n === 2 ? (2048 - this.c3.freq) * 2 : NOISE_DIV[R[0x12] & 7] << (R[0x12] >> 4); }
  sweepCalc() {
    const c = this.c1, d = c.shadow >> (this.areg[0] & 7); let f;
    if (this.areg[0] & 8) { f = c.shadow - d; c.neg = 1; } else f = c.shadow + d;
    if (f > 2047) c.on = 0; return f;
  }
  apuSeq() {
    if (!(this.areg[0x16] & 0x80)) return;
    const s = this.seq, R = this.areg, all = [this.c1, this.c2, this.c3, this.c4]; this.seq = (s + 1) & 7;
    if (!(s & 1)) for (const c of all) if (c.lenOn && c.len && !--c.len) c.on = 0;
    if (s === 2 || s === 6) { const c = this.c1; if (--c.sweep <= 0) { const p = R[0] >> 4 & 7; c.sweep = p || 8; if (c.sOn && p) { const f = this.sweepCalc(); if (f < 2048 && R[0] & 7) { c.freq = c.shadow = f; R[3] = f; this.sweepCalc(); } } } }
    if (s === 7) for (const n of [0, 1, 3]) { const c = all[n], e = R[n * 5 + 2], p = e & 7; if (p && --c.env <= 0) { c.env = p; if (e & 8) { if (c.vol < 15) c.vol++; } else if (c.vol) c.vol--; } }
  }
  apuRun() { // average each channel over every output sample, which keeps aliasing low
    const per = 4194304 / this.rate, R = this.areg, A = this.acc, c1 = this.c1, c2 = this.c2, c3 = this.c3, c4 = this.c4;
    let left = this.apuOwed; this.apuOwed = 0;
    const charge = 0.999958 ** per, p0 = this.period(0), p1 = this.period(1), p2 = this.period(2), p3 = this.period(3), quiet = (R[0x12] >> 4) > 13;
    const d1 = DUTY[R[1] >> 6], d2 = DUTY[R[6] >> 6], sh = [4, 0, 1, 2][R[0x0c] >> 5 & 3];
    while (left > 0) {
      const n = Math.min(left, per - this.phase); left -= n; this.phase += n;
      if (c1.on) { let k = n; while (k > 0) { const m = Math.min(k, c1.t); if (d1 >> c1.pos & 1) A[0] += m * c1.vol; k -= m; if ((c1.t -= m) <= 0) { c1.t = p0; c1.pos = (c1.pos + 1) & 7; } } }
      if (c2.on) { let k = n; while (k > 0) { const m = Math.min(k, c2.t); if (d2 >> c2.pos & 1) A[1] += m * c2.vol; k -= m; if ((c2.t -= m) <= 0) { c2.t = p1; c2.pos = (c2.pos + 1) & 7; } } }
      if (c3.on) { let k = n; while (k > 0) { const m = Math.min(k, c3.t), b = this.wave[c3.pos >> 1]; A[2] += m * ((c3.pos & 1 ? b & 15 : b >> 4) >> sh); k -= m; if ((c3.t -= m) <= 0) { c3.t = p2; c3.pos = (c3.pos + 1) & 31; } } }
      if (c4.on) { let k = n; while (k > 0) { const m = quiet ? k : Math.min(k, c4.t); if (!(c4.lfsr & 1)) A[3] += m * c4.vol; k -= m; if (!quiet && (c4.t -= m) <= 0) { c4.t = p3; const l = c4.lfsr, f = (l ^ l >> 1) & 1; let v = l >> 1 | f << 14; if (R[0x12] & 8) v = v & ~64 | f << 6; c4.lfsr = v; } } }
      if (this.phase >= per - 1e-6) {
        this.phase = 0; let l = 0, r = 0; const pan = R[0x15], on = [c1.dac, c2.dac, c3.dac, c4.dac];
        for (let i = 0; i < 4; i++) { if (on[i]) { const s = A[i] / per / 7.5 - 1; if (pan >> i + 4 & 1) l += s; if (pan >> i & 1) r += s; } A[i] = 0; }
        l *= ((R[0x14] >> 4 & 7) + 1) / 32; r *= ((R[0x14] & 7) + 1) / 32;
        const ol = l - this.capL, or = r - this.capR; this.capL = l - ol * charge; this.capR = r - or * charge;
        if (this.count < 16384) { this.left[this.count] = ol; this.right[this.count++] = or; }
      }
    }
  }

  // ---------- save states ----------
  static SKIP = new Set(['rom', 'rate', 'left', 'right', 'count', 'keys', 'raw', 'fb', 'saveDirty', 'phase']);
  saveState() { const o = { v: 1 }; for (const k of Object.keys(this)) if (!GB.SKIP.has(k)) o[k] = structuredClone(this[k]); return o; }
  loadState(s) { if (s?.v !== 1) throw new Error('That save state is from another version.'); for (const [k, v] of Object.entries(s)) if (k !== 'v') this[k] = structuredClone(v); this.count = 0; this.phase = 0; this.saveDirty = true; }
}
if (typeof module !== 'undefined') module.exports = { GB };
