import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after } from 'node:test';
const dir = await mkdtemp(path.join(tmpdir(), 'tcg-bot-'));
after(() => rm(dir, { recursive: true, force: true }));
await build({ entryPoints: ['worker/src/bot/decision.ts', 'worker/src/bot/quota.ts', 'worker/src/index.ts'], outdir: dir, outbase: 'worker/src', bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
  plugins: [{ name: 'cloudflare', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare', namespace: 'test' })); b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export class DurableObject { constructor(ctx, env) { this.ctx=ctx; this.env=env; } }', loader: 'js' })); } }] });
export const bot = await import(pathToFileURL(path.join(dir, 'bot/decision.js')));
export const quota = await import(pathToFileURL(path.join(dir, 'bot/quota.js')));
export const worker = (await import(pathToFileURL(path.join(dir, 'index.js')))).default;
