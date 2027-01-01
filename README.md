# Dotbox

A handheld that runs your own Game Boy, Game Boy Color, Game Boy Advance and PS1 game files in the browser. No games are included, and nothing you add leaves your device.

Everything here is plain HTML and JavaScript. Put the files on any https web host (GitHub Pages works) and open the address.

## Made from

- PS1: [PCSX-ReARMed](https://github.com/libretro/pcsx_rearmed), commit e18c57469424764b191275868fa292da5899cb42, GNU GPL v3 or later (see `LICENSE-GPL.txt`), with the change in `psx-card-fix.txt`. Built with Emscripten 3.1.6: `emmake make -f Makefile.libretro platform=emscripten`, then linked with `emcc`.
- Game Boy Color and Advance: [mGBA](https://github.com/mgba-emu/mgba), [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/), unmodified, from [mGBA-wasm](https://github.com/wasm-gaming/mGBA-wasm) 0.3.1.
- Species facts for the trade screen: [pret/pokered](https://github.com/pret/pokered).
- Dotbox itself, including the original Game Boy core and the game Comet Kid, is shared under the GNU GPL v3 or later so the parts can be combined.

Not affiliated with Nintendo or Sony.
