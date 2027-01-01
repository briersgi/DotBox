// What the Home Screen version adds: saving backups through the share sheet, offline use, and an install hint.
window.claude = { use: async name => name === 'downloads' ? { async save({ filename, data }) {
  const file = new File([data], filename, { type: 'application/zip' });
  if (/iPad|iPhone|iPod|Android/.test(navigator.userAgent) || navigator.maxTouchPoints > 1) if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return { status: 'saved' }; } catch (e) { if (e.name === 'AbortError') throw { code: 'declined' }; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); return { status: 'saved' };
} } : null };
navigator.storage?.persist?.().catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn('offline mode', e));
addEventListener('DOMContentLoaded', () => {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  if (!ios || navigator.standalone || matchMedia('(display-mode: standalone)').matches) return;
  const d = document.createElement('div'); d.id = 'install';
  d.style.cssText = 'position:fixed;inset:0;z-index:9;background:#2a1a35;color:#fff1dc;display:grid;place-content:center;justify-items:center;gap:14px;padding:28px;text-align:center;font-size:18px';
  d.innerHTML = '<img src="icon-180.png" width="110" height="110" alt="" style="border-radius:24px"><b style="font-size:24px">Add Dotbox to your Home Screen</b><span>Tap Safari\u2019s Share button, then Add to Home Screen.<br>Open it from the new icon, and add your games there.</span><button style="padding:0 20px;border-radius:14px;background:#fff1dc;color:#2a1a35">Use it in Safari instead</button>';
  d.querySelector('button').onclick = () => d.remove(); document.body.append(d);
});
