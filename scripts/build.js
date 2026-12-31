/**
 * Build script — assembles a deployable dist/ folder.
 *
 * dist/
 *   public/          ← frontend (index.html, app.js, styles.css)
 *   routes/          ← backend routes
 *   server.js
 *   database.js
 *   package.json     ← production deps only (no devDependencies)
 *
 * Usage: npm run build
 * Deploy: copy dist/ to your server, then run: npm install && npm start
 */

const fs   = require('fs');
const path = require('path');

const ROOT    = path.join(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');
const DIST    = path.join(ROOT, 'dist');
const PUBLIC  = DIST; // static files go to dist/ root (alongside server.js)

// ── helpers ──────────────────────────────────────────────────────────────────

function rmrf(dir) {
    if (!fs.existsSync(dir)) return;
    fs.rmSync(dir, { recursive: true, force: true });
}

function copyFile(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
}

function copyDir(src, dest, exclude = []) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        if (exclude.includes(entry.name)) continue;
        const s = path.join(src, entry.name);
        const d = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(s, d, exclude);
        else fs.copyFileSync(s, d);
    }
}

// ── build ────────────────────────────────────────────────────────────────────

console.log('🔨 Building dist/ ...\n');

// 1. Clean previous build
rmrf(DIST);
console.log('  ✓ Cleaned dist/');

// 2. Copy frontend assets → dist/public/
const frontendFiles = [
    'index.html', 'app.js', 'styles.css', 'config.js', 'favicon.svg',
    'robots.txt', 'manifest.json',
];
for (const file of frontendFiles) {
    const src = path.join(ROOT, file);
    if (!fs.existsSync(src)) { console.warn(`  ⚠ Missing frontend file: ${file}`); continue; }
    copyFile(src, path.join(PUBLIC, file));
}
console.log('  ✓ Copied frontend → dist/public/');

// 3. Copy backend files → dist/
const backendFiles = ['server.js', 'database.js'];
for (const file of backendFiles) {
    copyFile(path.join(BACKEND, file), path.join(DIST, file));
}
copyDir(path.join(BACKEND, 'routes'), path.join(DIST, 'routes'));
copyDir(path.join(BACKEND, 'middleware'), path.join(DIST, 'middleware'));
console.log('  ✓ Copied backend → dist/');

// 4. Write production package.json (only runtime deps, no devDependencies)
const backendPkg = JSON.parse(fs.readFileSync(path.join(BACKEND, 'package.json'), 'utf8'));
const prodPkg = {
    name: 'portfolio-analytics',
    version: backendPkg.version || '1.0.0',
    description: 'Portfolio Analytics',
    main: 'server.js',
    scripts: { start: 'node server.js' },
    dependencies: backendPkg.dependencies || {}
};
fs.writeFileSync(path.join(DIST, 'package.json'), JSON.stringify(prodPkg, null, 2));
console.log('  ✓ Wrote dist/package.json');

// 5. Copy .env.example (NOT .env — never include secrets in builds)
const envExample = path.join(ROOT, '.env.example');
if (fs.existsSync(envExample)) {
    copyFile(envExample, path.join(DIST, '.env.example'));
    console.log('  ✓ Copied .env.example');
}

// 6. Write .gitignore so node_modules isn't committed if user uses git on server
fs.writeFileSync(path.join(DIST, '.gitignore'), 'node_modules/\n.env\n');

// ── summary ──────────────────────────────────────────────────────────────────

console.log(`
Build complete!

dist/ structure:
  index.html, app.js, styles.css, config.js  (frontend)
  robots.txt, manifest.json
  routes/       (backend routes)
  server.js
  database.js
  package.json
  .env.example

Deploy to your server:
  1. Copy the dist/ folder
  2. cd dist && npm install
  3. Copy .env.example to .env and set DATABASE_URL
  4. npm start           (or use PM2: pm2 start server.js)
`);
