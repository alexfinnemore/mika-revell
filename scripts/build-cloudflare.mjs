// Static Cloudflare build: preserve the original Vercel build path.
// Approved public artwork originals are stored under public/media/.
// Only images referenced by the emitted public HTML are written to the public output.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const root = process.cwd();
const dist = path.join(root, 'dist');
const env = { ...process.env, PUBLIC_CLOUDFLARE_STATIC: 'true', SKIP_LEGACY_IMAGE_FETCH: '1' };

function run(command, args) {
  const result = spawnSync(command, args, { env, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}
async function files(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const paths = await Promise.all(entries.map((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : p;
  }));
  return paths.flat();
}
const hash = (src) => createHash('sha256').update(src).digest('hex').slice(0, 32);

// The standard build also generates Tina's admin bundle. Enable it only when
// the owner has securely provisioned the correct Tina Cloud configuration.
if (process.env.CF_PAGES === '1' && process.env.CF_PAGES_BRANCH === 'master' && process.env.BUILD_TINA_ADMIN !== '1') {
  throw new Error('Production Cloudflare build requires the configured Tina editor. Explicit staging previews may omit it.');
}
run('npm', ['run', 'images:dimensions']);
if (process.env.BUILD_TINA_ADMIN === '1') {
  if (!process.env.TINA_CLIENT_ID || !process.env.TINA_TOKEN) throw new Error('Tina Cloud build configuration is missing');
  run('npm', ['exec', '--', 'tinacms', 'build', '--skip-cloud-checks']);
  run('npm', ['run', 'check:schema']);
}

// Optional fallback: use only a separately verified existing public editor shell.
// Do not commit generated editor bundles or upload environment files.
const publicShell = process.env.TINA_PUBLIC_SHELL_DIR;
await fs.rm(dist, { recursive: true, force: true });
run('npm', ['exec', '--', 'astro', 'build']);

const sourceFiles = (await files(path.join(root, 'src/content'))).filter((p) => /\.(ya?ml|md)$/.test(p));
const sources = new Map();
for (const p of sourceFiles) {
  const text = await fs.readFile(p, 'utf8');
  for (const src of text.match(/(?:https?:\/\/|\/media\/)[^\s"'<>\)]+\.(?:jpe?g|png|webp|avif|gif)/gi) || []) {
    sources.set(hash(src), src);
  }
}
const dimensions = JSON.parse(await fs.readFile(path.join(root, 'src/data/image-dimensions.json'), 'utf8'));
for (const src of Object.keys(dimensions)) sources.set(hash(src), src);

const requests = new Map();
for (const f of (await files(dist)).filter((p) => p.endsWith('.html') && !p.includes('/admin/'))) {
  const html = await fs.readFile(f, 'utf8');
  for (const match of html.matchAll(/\/cloudflare-images\/([a-f0-9]{32})-(640|1280|1920)\.webp/g)) {
    if (!requests.has(match[1])) requests.set(match[1], new Set());
    requests.get(match[1]).add(Number(match[2]));
  }
}
const output = path.join(dist, 'cloudflare-images');
await fs.mkdir(output, { recursive: true });
let total = 0;
const jobs = [...requests];
async function buildImage([id, widths]) {
  const src = sources.get(id);
  if (!src) throw new Error(`Missing original source for image ${id}`);
  // Fail closed if a public page unexpectedly references an unmigrated image.
  // Hidden legacy content is not copied or fetched until approved for publication.
  if (!src.startsWith('/media/')) throw new Error(`Public page requires a local approved original for image ${id}`);
  const mediaRoot = path.resolve(root, 'public/media');
  const original = path.resolve(root, 'public', src.slice(1));
  if (!original.startsWith(mediaRoot + path.sep)) throw new Error('Invalid media path');
  const bytes = await fs.readFile(original);
  for (const width of widths) {
    const dest = path.join(output, `${id}-${width}.webp`);
    const info = await sharp(bytes).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 92 }).toFile(dest);
    if (info.size >= 25 * 1024 * 1024) throw new Error('Output exceeds Cloudflare Pages asset cap');
    total += info.size;
  }
}
for (let i = 0; i < jobs.length; i += 4) await Promise.all(jobs.slice(i, i+4).map(buildImage));
console.log(`Built ${requests.size} public image sources into ${output}, ${total} bytes.`);
if (publicShell && process.env.BUILD_TINA_ADMIN !== '1') {
  // This must be an operator-verified static mirror of the already-public shell.
  await fs.access(path.join(publicShell, 'index.html'));
  await fs.cp(publicShell, path.join(dist, 'admin'), { recursive: true });
}
try { await fs.rm(path.join(dist,'admin','.gitignore')); } catch {}
