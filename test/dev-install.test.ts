import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { devInstall } from '../src/dev-install.js';
import { build, tempDir } from './helpers.js';

describe('install-dev', () => {
  it('deploys the workbuddy artifact into my-experts with a manifest entry and drops the app cache', () => {
    const wbHome = tempDir();
    process.env.WORKBUDDY_HOME = wbHome;
    onTestFinished(() => { delete process.env.WORKBUDDY_HOME; });

    const myExperts = path.join(wbHome, 'plugins', 'marketplaces', 'my-experts');
    // A stale copy, a warm app cache, and a marketplace with a foreign entry:
    // all three must be reconciled by the deploy.
    mkdirSync(path.join(myExperts, 'plugins', 'demo-bundle'), { recursive: true });
    mkdirSync(path.join(wbHome, 'plugins', 'cache', 'my-experts', 'demo-bundle'), { recursive: true });
    mkdirSync(path.join(myExperts, '.codebuddy-plugin'), { recursive: true });
    writeFileSync(path.join(myExperts, '.codebuddy-plugin', 'marketplace.json'), JSON.stringify({
      name: 'my-experts', plugins: [
        { name: 'demo-bundle', source: './plugins/demo-bundle', version: '0.0.0' },
        { name: 'other-expert', source: './plugins/other-expert' },
      ],
    }));

    const result = build({ targets: ['workbuddy'] });
    const line = devInstall(result.targets[0]);
    expect(line).toContain('dev-installed demo-bundle');
    expect(line).toContain('my-experts');

    const pluginDir = path.join(myExperts, 'plugins', 'demo-bundle');
    expect(existsSync(path.join(pluginDir, '.codebuddy-plugin/plugin.json'))).toBe(true);
    expect(existsSync(path.join(pluginDir, '.mcp.json'))).toBe(true);
    // The badge reads avatarUrl; the built manifest has none, so the installed
    // copy gets the file:// patch.
    const installed = JSON.parse(readFileSync(path.join(pluginDir, '.codebuddy-plugin/plugin.json'), 'utf8'));
    expect(installed.avatarUrl).toMatch(/^file:\/.*expert\.png$/);

    const marketplace = JSON.parse(readFileSync(path.join(myExperts, '.codebuddy-plugin', 'marketplace.json'), 'utf8'));
    expect(marketplace.plugins).toEqual([
      { name: 'other-expert', source: './plugins/other-expert' },
      { name: 'demo-bundle', source: './plugins/demo-bundle', description: 'Demo bundle for harness-pack tests', version: '0.0.0' },
    ]);
    expect(existsSync(path.join(wbHome, 'plugins', 'cache', 'my-experts', 'demo-bundle'))).toBe(false);
  });

  it('reports in-place and cache-copy harnesses without touching the filesystem', () => {
    const claude = devInstall({ key: 'claude-code', outDir: '/tmp/x/claude-code', preset: 'claude-code' });
    expect(claude).toContain('--plugin-dir /tmp/x/claude-code');
    expect(claude).toContain('/reload-plugins');
    const codex = devInstall({ key: 'codex', outDir: '/tmp/x/codex', preset: 'codex' });
    expect(codex).toContain('cache copy');
    expect(codex).toContain('~/.agents/skills');
  });

  it('restores the doubao binding and sync baseline, uploads via dbx, and persists both afterwards', () => {
    // A stub dbx stands in for the real CLI (which may exist on this machine
    // and must never see a test upload): it records its arguments and
    // succeeds, except --version probes, which answer so the flow proceeds.
    const stubDir = tempDir();
    const calls: string[] = [];
    const stub = path.join(stubDir, 'dbx');
    writeFileSync(stub, `#!/bin/sh\n[ "$1" = "--version" ] && exit 0\necho "$@" >> ${JSON.stringify(path.join(stubDir, 'calls.log'))}\nexit 0\n`);
    chmodSync(stub, 0o755); // non-executable PATH entries are skipped, reaching a real dbx
    process.env.PATH = `${stubDir}:${process.env.PATH}`;
    onTestFinished(() => { process.env.PATH = process.env.PATH!.replace(`${stubDir}:`, ''); });

    const dist = tempDir();
    const outDir = path.join(dist, 'doubao');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(path.join(dist, '.dbx-bindings', 'doubao', '.dbx'), { recursive: true });
    writeFileSync(path.join(dist, '.dbx-bindings', 'doubao', 'project.json'), '{"resourceId":"kept"}');
    writeFileSync(path.join(dist, '.dbx-bindings', 'doubao', '.dbx', 'project.json'), '{"baseVersion":"1.0.0"}');

    const line = devInstall({ key: 'doubao', outDir, preset: 'doubao' });
    expect(line).toContain('uploaded to your Doubao account');
    // Binding and baseline came back inside the artifact before the upload
    // and were persisted afterwards for the next build cycle.
    expect(readFileSync(path.join(outDir, 'project.json'), 'utf8')).toBe('{"resourceId":"kept"}');
    expect(readFileSync(path.join(outDir, '.dbx', 'project.json'), 'utf8')).toBe('{"baseVersion":"1.0.0"}');
    expect(readFileSync(path.join(dist, '.dbx-bindings', 'doubao', 'project.json'), 'utf8')).toBe('{"resourceId":"kept"}');
    expect(readFileSync(path.join(dist, '.dbx-bindings', 'doubao', '.dbx', 'project.json'), 'utf8')).toBe('{"baseVersion":"1.0.0"}');
    // The real deploy shape: one upload, no pull round-trip when content is
    // in sync.
    calls.push(...readFileSync(path.join(stubDir, 'calls.log'), 'utf8').trim().split('\n'));
    expect(calls).toEqual([expect.stringContaining('upload')]);
    expect(calls[0]).toContain('--source');
  });

  it('invalidates the doubao client workspace install view for the deployed resource', () => {
    const stubDir = tempDir();
    const stub = path.join(stubDir, 'dbx');
    writeFileSync(stub, '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\necho "$@" >> /dev/null\nexit 0\n');
    chmodSync(stub, 0o755);
    process.env.PATH = `${stubDir}:${process.env.PATH}`;
    onTestFinished(() => { process.env.PATH = process.env.PATH!.replace(`${stubDir}:`, ''); });

    const clientHome = tempDir();
    process.env.DOUBAO_WORK_HOME = clientHome;
    onTestFinished(() => { delete process.env.DOUBAO_WORK_HOME; });
    const view = path.join(clientHome, 'Profile 9', '.doubaowork', 'agent_mode', 'workspace', 'plugins', '424242');
    mkdirSync(view, { recursive: true });

    const dist = tempDir();
    const outDir = path.join(dist, 'doubao');
    mkdirSync(path.join(dist, '.dbx-bindings', 'doubao'), { recursive: true });
    writeFileSync(path.join(dist, '.dbx-bindings', 'doubao', 'project.json'), '{"resourceId":"424242"}');

    const line = devInstall({ key: 'doubao', outDir, preset: 'doubao' });
    expect(line).toContain('local install view invalidated');
    expect(existsSync(view)).toBe(false);
  });

  it('leaves the doubao install-view message off when the client has no workspace view', () => {
    const stubDir = tempDir();
    const stub = path.join(stubDir, 'dbx');
    writeFileSync(stub, '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\nexit 0\n');
    chmodSync(stub, 0o755);
    process.env.PATH = `${stubDir}:${process.env.PATH}`;
    onTestFinished(() => { process.env.PATH = process.env.PATH!.replace(`${stubDir}:`, ''); });
    process.env.DOUBAO_WORK_HOME = tempDir();
    onTestFinished(() => { delete process.env.DOUBAO_WORK_HOME; });

    const dist = tempDir();
    const outDir = path.join(dist, 'doubao');
    mkdirSync(outDir, { recursive: true });

    const line = devInstall({ key: 'doubao', outDir, preset: 'doubao' });
    expect(line).toBe('uploaded to your Doubao account (personal domain)');
  });

  it('sets HARNESS_PACK_DEV=1 for build steps only when installing for dev', () => {
    const probe = (dev: boolean) => {
      let root = '';
      build({ targets: ['codex'], dev }, (r) => {
        root = r;
        writeFileSync(path.join(r, 'pack.yaml'), readFileSync(path.join(r, 'pack.yaml'), 'utf8')
          .replace('- node scripts/pack.mjs', "- node scripts/pack.mjs\n  - node -e \"require('fs').writeFileSync('devenv.txt', process.env.HARNESS_PACK_DEV ?? 'unset')\""));
      });
      return readFileSync(path.join(root, 'devenv.txt'), 'utf8');
    };
    expect(probe(true)).toBe('1');
    expect(probe(false)).toBe('unset');
  });
});
