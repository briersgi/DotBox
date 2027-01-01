// Trading for Red, Blue and Yellow, done directly in the 32 KB battery save. No DOM in here.
const Trade = (() => {
  const NAME = 0x2598, DEX_OWN = 0x25a3, DEX_SEEN = 0x25b6, PARTY = 0x2f2c, MONS = 0x2f34, OTS = 0x303c, NICKS = 0x307e, SUM = 0x3523;
  const TYPES = { 0: 'Normal', 1: 'Fighting', 2: 'Flying', 3: 'Poison', 4: 'Ground', 5: 'Rock', 7: 'Bug', 8: 'Ghost', 20: 'Fire', 21: 'Water', 22: 'Grass', 23: 'Electric', 24: 'Psychic', 25: 'Ice', 26: 'Dragon' };
  const byId = new Map(); DEX1.forEach((d, n) => d && byId.set(d[1], n));
  const EXTRA = { 0x7f: ' ', 0xe0: "'", 0xe1: 'PK', 0xe2: 'MN', 0xe3: '-', 0xe6: '?', 0xe7: '!', 0xe8: '.', 0xef: '♂', 0xf3: '/', 0xf4: ',', 0xf5: '♀', 0xbd: "'s", 0xba: 'é' };
  const decode = b => { let s = ''; for (const c of b) { if (c === 0x50) break; s += c >= 0x80 && c < 0x9a ? String.fromCharCode(c - 63) : c >= 0xa0 && c < 0xba ? String.fromCharCode(c - 63) : c >= 0xf6 ? String.fromCharCode(c - 0xf6 + 48) : EXTRA[c] ?? '?'; } return s; };
  const encode = s => { const o = new Uint8Array(11).fill(0x50); [...s].slice(0, 10).forEach((c, i) => { const u = c.charCodeAt(0); o[i] = u >= 65 && u < 91 ? u + 63 : u >= 97 && u < 123 ? u + 63 : u >= 48 && u < 58 ? u + 198 : +Object.keys(EXTRA).find(k => EXTRA[k] === c) || 0x7f; }); return o; };
  const sum = s => { let t = 0; for (let i = NAME; i < SUM; i++) t += s[i]; return ~t & 255; };
  const pretty = n => n.toLowerCase().replace(/(^|[ .])([a-z])/g, (m, a, b) => a + b.toUpperCase());

  function version(rom) {
    const t = String.fromCharCode(...rom.subarray(0x134, 0x143)).replace(/\0.*$/s, '');
    return t.startsWith('POKEMON RED') ? 'Red' : t.startsWith('POKEMON BLUE') ? 'Blue' : t.startsWith('POKEMON YELLOW') ? 'Yellow' : null;
  }
  // Refuse anything that does not look exactly like an English-layout save, rather than guess.
  function check(s) {
    if (!s || s.length < 0x8000) return 'Save inside the game first, then come back here.';
    if (sum(s) !== s[SUM]) return s.subarray(NAME, SUM + 1).every(v => v === s[NAME]) ? 'Save inside the game first, then come back here.' : 'This save could not be read, so trading is off for it.';
    const n = s[PARTY]; if (!n) return 'You need at least one Pokémon in your party.';
    if (n > 6 || s[PARTY + 1 + n] !== 0xff) return 'This save uses a different layout, so trading is off for it.';
    for (let i = 0; i < n; i++) if (!byId.has(s[PARTY + 1 + i]) || s[MONS + i * 44] !== s[PARTY + 1 + i]) return 'This save uses a different layout, so trading is off for it.';
    return '';
  }
  const party = s => Array.from({ length: s[PARTY] }, (_, i) => { const no = byId.get(s[PARTY + 1 + i]), nick = decode(s.subarray(NICKS + i * 11, NICKS + i * 11 + 11)); return { slot: i, no, name: pretty(DEX1[no][0]), nick: nick === DEX1[no][0] ? '' : nick, level: s[MONS + i * 44 + 33] }; });
  const owned = (s, no) => s[DEX_OWN + (no - 1 >> 3)] >> (no - 1 & 7) & 1;

  const take = (s, i) => ({ mon: s.slice(MONS + i * 44, MONS + i * 44 + 44), ot: s.slice(OTS + i * 11, OTS + i * 11 + 11), nick: s.slice(NICKS + i * 11, NICKS + i * 11 + 11) });
  function place(s, i, p) {
    s.set(p.mon, MONS + i * 44); s.set(p.ot, OTS + i * 11); s.set(p.nick, NICKS + i * 11); s[PARTY + 1 + i] = p.mon[0];
    const k = byId.get(p.mon[0]) - 1; s[DEX_OWN + (k >> 3)] |= 1 << (k & 7); s[DEX_SEEN + (k >> 3)] |= 1 << (k & 7); s[SUM] = sum(s);
  }
  const xpFor = (g, n) => Math.max(0, g === 0 ? n ** 3 : g === 3 ? Math.floor(6 * n ** 3 / 5) - 15 * n * n + 100 * n - 140 : g === 4 ? Math.floor(4 * n ** 3 / 5) : Math.floor(5 * n ** 3 / 4));
  const w16 = (m, at, v) => { m[at] = v >> 8; m[at + 1] = v; }, r16 = (m, at) => m[at] << 8 | m[at + 1];
  function stats(m) { // from species, level, stat experience and DVs, as the game computes them
    const d = DEX1[byId.get(m[0])], L = m[33], a = m[27] >> 4, f = m[27] & 15, v = m[28] >> 4, c = m[28] & 15, dv = [(a & 1) << 3 | (f & 1) << 2 | (v & 1) << 1 | c & 1, a, f, v, c], was = r16(m, 34);
    for (let i = 0; i < 5; i++) { const e = Math.min(255, Math.ceil(Math.sqrt(r16(m, 17 + i * 2)))) >> 2; w16(m, 34 + i * 2, Math.floor(((d[2 + i] + dv[i]) * 2 + e) * L / 100) + (i ? 5 : L + 10)); }
    return r16(m, 34) - was;
  }
  function make(no, level) { // a new Pokemon with the moves it would know at this level
    const d = DEX1[no], m = new Uint8Array(44), L = Math.max(level, MIN_LEVEL[no]), R = () => Math.random() * 256 | 0; let mv = [...d[11]];
    for (let i = 0; i < d[12].length; i += 2) if (d[12][i] <= L && !mv.includes(d[12][i + 1])) { mv.push(d[12][i + 1]); if (mv.length > 4) mv.shift(); }
    m[0] = d[1]; m[3] = m[33] = L; m[5] = d[7]; m[6] = d[8]; m[7] = d[9]; mv.forEach((x, i) => { m[8 + i] = x; m[29 + i] = MOVE_PP[x]; });
    w16(m, 12, 1996); const x = xpFor(d[10], L); m[14] = x >> 16; m[15] = x >> 8; m[16] = x; m[27] = R(); m[28] = R(); stats(m); w16(m, 1, r16(m, 34));
    return { mon: m, ot: encode('DOTBOX'), nick: encode(d[0]) };
  }
  function evolve(p) { // species that change when traded
    const no = byId.get(p.mon[0]), to = DEX1[no][13]; if (!to) return p;
    const m = p.mon.slice(), d = DEX1[to], plain = decode(p.nick) === DEX1[no][0];
    m[0] = d[1]; m[5] = d[7]; m[6] = d[8]; const up = stats(m), hp = r16(m, 1); if (hp) w16(m, 1, hp + up);
    return { mon: m, ot: p.ot, nick: plain ? encode(d[0]) : p.nick };
  }
  const guard = s => { const e = check(s); if (e) throw Error(e); return s.slice(); };
  // each returns new saves and leaves the ones passed in alone
  const withTrader = (s, i, no) => { const o = guard(s), lv = o[MONS + i * 44 + 33]; place(o, i, make(no, lv)); return o; };
  const andBack = (s, i) => { const o = guard(s); place(o, i, evolve(take(o, i))); return o; };
  const between = (a, i, b, j) => { const x = guard(a), y = guard(b), p = take(x, i), q = take(y, j); place(x, i, evolve(q)); place(y, j, evolve(p)); return [x, y]; };

  const N = s => s.split(' ').map(n => DEX1.findIndex(d => d && d[0] === n));
  const ONLY = {
    Red: N('SANDSHREW SANDSLASH VULPIX NINETALES MEOWTH PERSIAN BELLSPROUT WEEPINBELL VICTREEBEL MAGMAR PINSIR'),
    Blue: N('EKANS ARBOK ODDISH GLOOM VILEPLUME MANKEY PRIMEAPE GROWLITHE ARCANINE SCYTHER ELECTABUZZ'),
    Yellow: N('WEEDLE KAKUNA BEEDRILL EKANS ARBOK RAICHU MEOWTH PERSIAN KOFFING WEEZING JYNX ELECTABUZZ MAGMAR'),
  };
  const starters = N('BULBASAUR IVYSAUR VENUSAUR CHARMANDER CHARMELEON CHARIZARD SQUIRTLE WARTORTLE BLASTOISE');
  const picks = N('HITMONLEE HITMONCHAN OMANYTE OMASTAR KABUTO KABUTOPS VAPOREON JOLTEON FLAREON');
  const offers = v => [['Not found in ' + v, ONLY[v]], ['Needs a trade or an event', N('ALAKAZAM MACHAMP GOLEM GENGAR MEW')], ['You only get to pick one', v === 'Yellow' ? picks : [...starters, ...picks]]];
  const describe = no => ({ no, name: pretty(DEX1[no][0]), types: [...new Set([DEX1[no][7], DEX1[no][8]])].map(t => TYPES[t]).join(', '), min: MIN_LEVEL[no], becomes: DEX1[no][13] ? pretty(DEX1[DEX1[no][13]][0]) : '' });
  return { version, check, party, owned, withTrader, andBack, between, offers, describe, _: { make, evolve, stats, take, place, encode, decode, sum, xpFor, byId } };
})();
if (typeof module !== 'undefined') module.exports = { Trade };
