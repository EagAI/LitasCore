const path = require('path');
const fs = require('fs');
const { GlobalFonts } = require('@napi-rs/canvas');

// Windows: Segoe. VPS (Linux): Segoe nėra, o „system-ui, sans-serif“ napi-canvas'e neranda jokio šrifto
// (raidės tampa kvadratėliais), todėl šeimas vardinam aiškiai. Math/Symbols/Emoji — „fancy“ vardams.
const winFonts = path.join(process.env.SystemRoot || 'C:/Windows', 'Fonts');
const hasSegoe =
  fs.existsSync(path.join(winFonts, 'segoeuib.ttf')) && fs.existsSync(path.join(winFonts, 'segoeui.ttf'));

if (hasSegoe) {
  GlobalFonts.registerFromPath(path.join(winFonts, 'segoeuib.ttf'), 'SegoeB');
  GlobalFonts.registerFromPath(path.join(winFonts, 'segoeui.ttf'), 'Segoe');
}

const FALLBACK =
  '"Noto Sans", "DejaVu Sans", "Segoe UI Symbol", "Noto Sans Math", "Cambria Math", ' +
  '"Noto Sans Symbols", "Noto Sans Symbols 2", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';

/** @param {'b'|'r'} weight */
function font(weight, px) {
  const bold = weight === 'b';
  const main = hasSegoe ? `${bold ? 'SegoeB' : 'Segoe'}, ` : '';
  return `${bold ? 'bold ' : ''}${px}px ${main}${FALLBACK}`;
}

module.exports = { font };
