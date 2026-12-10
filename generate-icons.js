/**
 * SJrMusic Brand Icon Generator
 * Renders crisp raster PNG icons directly from the canonical vector SVGs:
 *   - icons/sjr-logo-icon.svg      -> icon-512.png, icon-192.png (transparent squircle)
 *   - icons/sjr-logo-maskable.svg  -> icon-maskable-512.png, icon-maskable-192.png, apple-touch-icon.png (full-bleed)
 *
 * Usage: node generate-icons.js
 * Uses locally installed Chrome or Edge in headless mode (no native node-canvas build needed).
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const iconsDir = path.join(__dirname, 'icons');

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('Could not find Chrome or Edge binary. Set CHROME_PATH env var.');
}

function renderSvgToPng(browser, svgPath, outPath, size, transparentBg) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sjr-icon-'));
  const htmlPath = path.join(tmpDir, 'render.html');
  const profileDir = path.join(tmpDir, 'profile');
  const svgContent = fs.readFileSync(svgPath, 'utf8');

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; width: ${size}px; height: ${size}px; overflow: hidden; background: ${transparentBg ? 'transparent' : '#07060e'}; }
  svg { display: block; width: ${size}px; height: ${size}px; }
</style></head>
<body>${svgContent}</body>
</html>`;

  fs.writeFileSync(htmlPath, html, 'utf8');

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    `--window-size=${size},${size}`,
    '--force-device-scale-factor=1',
    '--hide-scrollbars',
    ...(transparentBg ? ['--default-background-color=00000000'] : []),
    `--screenshot=${outPath}`,
    'file:///' + htmlPath.replace(/\\/g, '/'),
  ];

  try {
    execFileSync(browser, args, { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const browser = findBrowser();
console.log('Using browser:', browser);

/* Keep legacy SVG filenames synced with the canonical SJr brand SVGs */
fs.copyFileSync(path.join(iconsDir, 'sjr-logo-icon.svg'), path.join(iconsDir, 'crown-note-logo.svg'));
fs.copyFileSync(path.join(iconsDir, 'sjr-logo-mark.svg'), path.join(iconsDir, 'crown-note-header.svg'));

const targets = [
  { svg: 'sjr-logo-icon.svg',     out: 'icon-512.png',          size: 512, transparent: true  },
  { svg: 'sjr-logo-icon.svg',     out: 'icon-192.png',          size: 192, transparent: true  },
  { svg: 'sjr-logo-maskable.svg', out: 'icon-maskable-512.png', size: 512, transparent: false },
  { svg: 'sjr-logo-maskable.svg', out: 'icon-maskable-192.png', size: 192, transparent: false },
  { svg: 'sjr-logo-maskable.svg', out: 'apple-touch-icon.png',  size: 180, transparent: false },
];

for (const t of targets) {
  const src = path.join(iconsDir, t.svg);
  const dst = path.join(iconsDir, t.out);
  renderSvgToPng(browser, src, dst, t.size, t.transparent);
  const kb = (fs.statSync(dst).size / 1024).toFixed(1);
  console.log(`✓ Generated icons/${t.out} (${t.size}x${t.size}, ${kb} KB)`);
}

console.log('\nDone! All SJrMusic brand assets generated.');
