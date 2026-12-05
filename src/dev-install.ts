// Per-harness development deployment: how a freshly built artifact runs on
// this machine, keyed by preset (mechanics per preset: see the README's
// install-dev section).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRESETS, type PresetName } from './presets.js';

export interface DevTarget {
  key: string;
  outDir: string;
  preset: PresetName;
}

// WorkBuddy: my-experts is a real marketplace directory the app scans on
// every listing (re-reading each plugin dir and reconciling the manifest
// itself), so deploying is rm+copy, one marketplace entry, and dropping the
// app's plugin cache - the app copies plugins out of that cache only when the
// entry is missing, so dropping it is what makes the next summon pick up the
// new content. Same flow as teamai's updater, minus the pin machinery.
function devInstallWorkbuddy(target: DevTarget): string {
  const cfg = process.env.WORKBUDDY_HOME ?? path.join(homedir(), '.workbuddy');
  const myExperts = path.join(cfg, 'plugins', 'marketplaces', 'my-experts');
  const manifest: Record<string, unknown> = JSON.parse(
    readFileSync(path.join(target.outDir, PRESETS.workbuddy.manifestDest), 'utf8'),
  );
  const name = typeof manifest.name === 'string' && manifest.name ? manifest.name : target.key;
  const pluginDir = path.join(myExperts, 'plugins', name);
  rmSync(pluginDir, { recursive: true, force: true });
  cpSync(target.outDir, pluginDir, { recursive: true });

  // The expert card reads `avatar` (the app resolves it to a data URL), but
  // the selection/assistant badge reads only `avatarUrl` and accepts file://
  // URLs; the app never maps one to the other for custom experts.
  if (typeof manifest.avatar === 'string' && manifest.avatar
    && !/^(https?|data|file):/.test(manifest.avatar) && !manifest.avatarUrl) {
    const patched = { ...manifest, avatarUrl: pathToFileURL(path.join(pluginDir, manifest.avatar)).href };
    writeFileSync(path.join(pluginDir, PRESETS.workbuddy.manifestDest), `${JSON.stringify(patched, null, 2)}\n`);
  }

  const entry = {
    name,
    source: `./plugins/${name}`,
    ...(typeof manifest.description === 'string' ? { description: manifest.description } : {}),
    ...(typeof manifest.version === 'string' && manifest.version ? { version: manifest.version } : {}),
  };
  const marketplaceFile = path.join(myExperts, '.codebuddy-plugin', 'marketplace.json');
  const marketplace: { name?: string; description?: string; plugins?: { name: string; source: string }[] } = {};
  try {
    Object.assign(marketplace, JSON.parse(readFileSync(marketplaceFile, 'utf8')));
  } catch { /* fresh marketplace */ }
  // Dedupe by name and source, the app's own manifest reconcile keys.
  const plugins = (marketplace.plugins ?? []).filter((e) => e.name !== entry.name && e.source !== entry.source);
  plugins.push(entry);
  mkdirSync(path.dirname(marketplaceFile), { recursive: true });
  writeFileSync(marketplaceFile, `${JSON.stringify({
    name: marketplace.name ?? 'my-experts',
    description: marketplace.description ?? 'my-experts marketplace (auto-generated)',
    plugins,
  }, null, 2)}\n`);

  rmSync(path.join(cfg, 'plugins', 'cache', 'my-experts', name), { recursive: true, force: true });
  return `dev-installed ${name} (${entry.version ?? 'unversioned'}) into ${myExperts} (cache invalidated) - summon it straight from the expert picker`;
}

// Doubao installs are account syncs, not disk copies: `dbx upload` saves the
// artifact as a formal personal version and auto-enables it for the account,
// and the client pulls it from the platform. The build wipes the artifact
// dir, so the platform-issued binding (project.json) and sync baseline
// (.dbx/) are kept beside it and restored before each upload - without them
// every run would mint a new personal plugin or refuse to upload.
//
// The client does not watch the platform for new versions: it plans installs
// from a list it refreshes only on reconcile, and materializes the content
// into a workspace install view that it keeps reusing. Dropping that view is
// the cache invalidation - the next client session re-downloads the latest
// version, the same way dropping the WorkBuddy plugin cache forces a re-copy.
// Drop the client's workspace install view of <resourceId> so the next
// session re-downloads it (the client does not watch the platform for new
// versions). DOUBAO_WORK_HOME overrides the client data root; the default is
// the standard layout with the profile dir discovered inside it. Best-effort:
// a missing view means nothing to invalidate, a failure just leaves the
// stale copy for the manual disable/enable path.
function dropDoubaoInstallView(projectJson: string): boolean {
  let invalidated = false;
  try {
    const resourceId = (JSON.parse(readFileSync(projectJson, 'utf8')) as { resourceId?: string }).resourceId;
    if (!resourceId) return false;
    const root = process.env.DOUBAO_WORK_HOME
      ?? (process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA ?? '', 'DoubaoWork', 'User Data')
        : path.join(homedir(), 'Library', 'Application Support', 'DoubaoWork'));
    for (const profile of existsSync(root) ? readdirSync(root) : []) {
      if (!/^(Profile \d+|Default)$/.test(profile)) continue;
      const view = path.join(root, profile, '.doubaowork', 'agent_mode', 'workspace', 'plugins', resourceId);
      if (existsSync(view)) {
        rmSync(view, { recursive: true, force: true });
        invalidated = true;
      }
    }
  } catch { /* best effort; the disable/enable path still refreshes */ }
  return invalidated;
}

function devInstallDoubao(target: DevTarget): string {
  const outDir = target.outDir;
  const bindings = path.join(path.dirname(outDir), '.dbx-bindings', target.key);
  const projectJson = path.join(outDir, 'project.json');
  const copyIfExists = (src: string, dest: string) => {
    if (existsSync(src)) cpSync(src, dest, { recursive: true });
  };
  copyIfExists(path.join(bindings, 'project.json'), projectJson);
  copyIfExists(path.join(bindings, '.dbx'), path.join(outDir, '.dbx'));
  if (spawnSync('dbx', ['--version'], { stdio: 'ignore' }).error) {
    return `dbx CLI not found - install it once with`
      + ` "npm install -g @doubao-dev/cli@rc --registry=https://registry.npmjs.org", log in with "dbx auth login" (browser), then rerun;`
      + ` artifact ready at ${outDir}`;
  }
  // Dev deploy = the personal domain (instant account-local install, no
  // review); enterprise/store distribution is a dbx dev / audit pipeline,
  // not install-dev. Enterprise accounts must spell the domain out.
  const upload = () => spawnSync('dbx', ['upload', '--cwd', outDir, '--source', 'personal'], { stdio: 'inherit' }).status ?? 1;
  let status = upload();
  if (status !== 0) {
    // The tree changed since the last synced version, so dbx guards against
    // clobbering an account-side update. Dev deploys are local-wins by
    // construction (the artifact is the build output): snapshot the remote,
    // resolve in favor of the local tree, retry once. The snapshot step
    // exits non-zero on the expected diff branch (it waits for a manual
    // --force / --resolved decision), so its status is not checked.
    // Unlike upload, pull has no --cwd: it must run inside the project.
    spawnSync('dbx', ['pull', '--source', 'personal'], { stdio: 'inherit', cwd: outDir });
    if (spawnSync('dbx', ['pull', '--resolved'], { stdio: 'inherit', cwd: outDir }).status !== 0) {
      return `dbx pull --resolved failed - resolve manually in ${outDir}`;
    }
    status = upload();
  }
  if (status !== 0) {
    return `dbx upload failed (exit ${status}) - check "dbx auth status"; artifact: ${outDir}`;
  }
  mkdirSync(bindings, { recursive: true });
  copyIfExists(projectJson, path.join(bindings, 'project.json'));
  copyIfExists(path.join(outDir, '.dbx'), path.join(bindings, '.dbx'));
  const invalidated = dropDoubaoInstallView(projectJson);
  return 'uploaded to your Doubao account (personal domain)'
    + (invalidated ? '; local install view invalidated - next session picks it up' : '');
}

const DEV_INSTALLERS: Record<PresetName, (target: DevTarget) => string> = {
  workbuddy: devInstallWorkbuddy,
  doubao: devInstallDoubao,
  // Claude Code loads a plugin directory in place for one session; nothing to
  // install and no refresh step beyond /reload-plugins.
  'claude-code': ({ outDir }) => `load in place: claude --plugin-dir ${outDir}`
    + ' (session-scoped <name>@inline, shadows the installed same-name plugin; /reload-plugins picks up edits)',
  // Codex has no in-place plugin loading: local-marketplace installs load a
  // cache copy, so the documented loop is reinstall + restart. Its skills are
  // the exception - they load in place from ~/.agents/skills.
  codex: ({ outDir }) => `codex loads installed plugins from a cache copy - reinstall from your local marketplace and restart Codex`
    + ` (artifact: ${outDir}; for in-place iteration symlink skills/ entries into ~/.agents/skills)`,
};

export function devInstall(target: DevTarget): string {
  return DEV_INSTALLERS[target.preset](target);
}
