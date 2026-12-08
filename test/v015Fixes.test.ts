import * as assert from 'assert';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { TerminalAskpassService, TerminalEnvCollection } from '../src/auth/terminalAskpassService';
import { InMemoryMemento, PersistentProfileStore } from '../src/profiles/profileStore';
import { SecretStore } from '../src/auth/secretStore';
import { AuthManager } from '../src/auth/authManager';
import { GitClient } from '../src/git/gitClient';
import { ProfileManager } from '../src/profiles/profileManager';
import { AccountVerifier } from '../src/auth/accountVerifier';
import { FolderRuleManager } from '../src/profiles/folderRuleManager';
import { HtmlBuilder } from '../src/webview/html';
import { GitProfile } from '../src/contracts';

function createMemoryEnvCollection(): { env: Map<string, string>; collection: TerminalEnvCollection } {
  const env = new Map<string, string>();
  return {
    env,
    collection: {
      replace: (k, v) => env.set(k, v),
      delete: k => {
        env.delete(k);
      },
    },
  };
}

describe('v0.15.0 Fixes Regression Suite', () => {
  describe('Req 2: TerminalAskpassService resolveActiveProfile (multi-root / bound-repo / folder-rule)', () => {
    it('uses resolveActiveProfile callback for env sync and /askpass responses instead of global active only', async () => {
      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitaxis-askpass-'));
      const store = new PersistentProfileStore(new InMemoryMemento());
      const secretStore = new SecretStore();
      const authManager = new AuthManager(secretStore);
      const gitClient = new GitClient('git');
      const pm = new ProfileManager(store, authManager, gitClient);

      const globalProfile = await pm.createProfile(
        {
          name: 'Global Personal',
          git: { name: 'Personal', email: 'personal@example.com' },
          github: { host: 'github.com', username: 'personal-user' },
          authentication: { type: 'pat', source: 'vs-code-secret-storage' },
        },
        'ghp_personal_token_123'
      );
      await pm.switchProfile(globalProfile.id);

      const repoBoundProfile = await pm.createProfile(
        {
          name: 'Work Repo',
          git: { name: 'Work', email: 'work@example.com' },
          github: { host: 'github.com', username: 'work-user' },
          authentication: { type: 'pat', source: 'vs-code-secret-storage' },
        },
        'ghp_work_token_456'
      );

      let resolvedProfile: GitProfile | undefined = repoBoundProfile;
      const { env, collection } = createMemoryEnvCollection();
      const service = new TerminalAskpassService(pm, collection, {
        storageDir: tmpDir,
        askpassJsPath: path.resolve(__dirname, '..', 'dist', 'askpass.js'),
        resolveActiveProfile: async () => resolvedProfile,
      });

      try {
        await service.start();
        const port = service.getPort();
        const token = env.get('GITAXIS_ASKPASS_TOKEN');
        assert.ok(port && token, 'Expected askpass server and token to be active for repoBoundProfile');

        // Request password via /askpass — should return repoBoundProfile's token, not globalProfile's
        const password = await new Promise<string>((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              path: '/askpass',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-gitaxis-token': token,
              },
            },
            res => {
              let data = '';
              res.on('data', chunk => (data += chunk));
              res.on('end', () => resolve(data));
            }
          );
          req.on('error', reject);
          req.write(JSON.stringify({ prompt: "Password for 'https://github.com':" }));
          req.end();
        });

        assert.strictEqual(password, 'ghp_work_token_456');

        // Switch resolved profile to undefined (or non-PAT) -> syncWithActiveProfile clears env
        resolvedProfile = undefined;
        await service.syncWithActiveProfile();
        assert.strictEqual(env.has('GIT_ASKPASS'), false);
      } finally {
        service.dispose();
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('Req 3: PersistentProfileStore.delete(id) updates/clears ACTIVE_PROFILE_KEY', () => {
    it('updates ACTIVE_PROFILE_KEY to next profile when active is deleted, and clears when last is deleted', async () => {
      const memento = new InMemoryMemento();
      const store = new PersistentProfileStore(memento);

      const p1 = await store.create({
        name: 'First',
        git: { name: 'One', email: 'one@example.com' },
        authentication: { type: 'none', source: 'user-input' },
      });
      const p2 = await store.create({
        name: 'Second',
        git: { name: 'Two', email: 'two@example.com' },
        authentication: { type: 'none', source: 'user-input' },
      });
      await store.setActive(p1.id);
      assert.strictEqual(memento.get('gitaxis.activeProfileId'), p1.id);

      await store.delete(p1.id);
      assert.strictEqual(memento.get('gitaxis.activeProfileId'), p2.id);

      await store.delete(p2.id);
      assert.strictEqual(memento.get('gitaxis.activeProfileId'), undefined);
    });
  });

  describe('Req 4: Split pushUrl preservation on profile switch', () => {
    it('derives owner/repo from pushOwner/pushRepository when rewriting remote.<name>.pushurl', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const authManager = new AuthManager(new SecretStore());
      const setRemoteCalls: Array<{ name: string; url: string; isPush?: boolean }> = [];

      const mockGitClient = new GitClient('git');
      mockGitClient.resolveRepositoryRoot = async p => p;
      mockGitClient.setLocalConfig = async () => {};
      mockGitClient.unsetLocalConfig = async () => {};
      mockGitClient.getLocalConfig = async (_repo, key) =>
        key === 'remote.origin.pushurl' ? 'https://github.com/my-fork/my-repo.git' : undefined;
      mockGitClient.getRemotes = async () => [
        {
          name: 'origin',
          host: 'github.com',
          owner: 'upstream-org',
          repository: 'upstream-repo',
          fetchUrl: 'https://github.com/upstream-org/upstream-repo.git',
          pushOwner: 'my-fork',
          pushRepository: 'my-repo',
          pushUrl: 'https://github.com/my-fork/my-repo.git',
        },
      ];
      mockGitClient.setRemoteUrl = async (_repo, name, url, isPush) => {
        setRemoteCalls.push({ name, url, isPush });
      };

      const pm = new ProfileManager(store, authManager, mockGitClient);
      const profile = await pm.createProfile({
        name: 'Dev',
        git: { name: 'Dev', email: 'dev@example.com' },
        github: { host: 'github.com', username: 'my-user' },
        authentication: { type: 'none', source: 'user-input' },
      });

      await pm.switchProfile(profile.id, 'C:/repos/fork-repo');

      const fetchCall = setRemoteCalls.find(c => !c.isPush);
      const pushCall = setRemoteCalls.find(c => c.isPush);
      assert.strictEqual(fetchCall?.url, 'https://my-user@github.com/upstream-org/upstream-repo.git');
      assert.strictEqual(pushCall?.url, 'https://my-user@github.com/my-fork/my-repo.git');
    });
  });

  describe('Req 5: Stale FolderRuleManager.resolveCache invalidation', () => {
    it('invalidates folderRuleManager cache when profile folderRules are updated or deleted', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const authManager = new AuthManager(new SecretStore());
      const gitClient = new GitClient('git');
      gitClient.resolveRepositoryRoot = async p => p;
      gitClient.getRemotes = async () => [];
      gitClient.getLocalConfig = async () => undefined;
      gitClient.getConfig = async () => undefined;

      const frm = new FolderRuleManager(os.tmpdir(), path.join(os.tmpdir(), 'nonexistent-gitconfig'));
      const pm = new ProfileManager(store, authManager, gitClient, undefined, frm);

      const p1 = await pm.createProfile({
        name: 'Work',
        git: { name: 'Work', email: 'work@example.com' },
        authentication: { type: 'none', source: 'user-input' },
        folderRules: ['C:/work/**'],
      });

      const resolved1 = await pm.resolveProfileForRepository('C:/work/app');
      assert.strictEqual(resolved1?.source, 'folder-rule');
      assert.strictEqual(resolved1?.profile.id, p1.id);

      // Update profile to remove folderRules
      await pm.updateProfile(p1.id, { folderRules: [] });

      const resolved2 = await pm.resolveProfileForRepository('C:/work/app');
      assert.notStrictEqual(resolved2?.source, 'folder-rule');
    });

    it('invalidates resolveProfile cache directly when folderRules change on same profile IDs', () => {
      const frm = new FolderRuleManager(os.tmpdir(), path.join(os.tmpdir(), 'nonexistent-gitconfig'));
      const profile: GitProfile = {
        id: 'p1',
        name: 'Work',
        git: { name: 'Work', email: 'work@example.com', scope: 'local' },
        authentication: { type: 'none', source: 'user-input' },
        metadata: { source: 'manual', imported: false },
        folderRules: ['C:/work/**'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      };

      assert.strictEqual(frm.resolveProfile('C:/work/app', [profile])?.profile.id, 'p1');
      const updatedProfile: GitProfile = { ...profile, folderRules: [] };
      assert.strictEqual(frm.resolveProfile('C:/work/app', [updatedProfile]), undefined);
    });

    it('matches ** remote globs across multiple / segments', () => {
      const frm = new FolderRuleManager(os.tmpdir(), path.join(os.tmpdir(), 'nonexistent-gitconfig'));
      assert.strictEqual(
        frm.matchesPattern('', 'https://github.com/acme/**', [
          { name: 'origin', fetchUrl: 'https://github.com/acme/sub/repo.git' },
        ]),
        true
      );
      assert.strictEqual(
        frm.matchesPattern('', 'https://github.com/acme/*', [
          { name: 'origin', fetchUrl: 'https://github.com/acme/sub/repo.git' },
        ]),
        false
      );
    });
  });

  describe('Req 7: AccountVerifier.verifySshKey with ssh -i command strings', () => {
    it('parses the -i key path cleanly instead of passing the entire ssh command string as -i argument', () => {
      assert.strictEqual(
        AccountVerifier.extractSshKeyPath('ssh -i /home/dev/.ssh/id_ed25519 -o IdentitiesOnly=yes'),
        '/home/dev/.ssh/id_ed25519'
      );
      assert.strictEqual(
        AccountVerifier.extractSshKeyPath('ssh -o IdentitiesOnly=yes -i "/Users/dev/.ssh/work key"'),
        '/Users/dev/.ssh/work key'
      );
      assert.strictEqual(
        AccountVerifier.extractSshKeyPath('~/.ssh/id_rsa'),
        path.join(os.homedir(), '.ssh', 'id_rsa').replace(/\\/g, '/')
      );
    });
  });

  describe('Req 8: HtmlBuilder respects allowGlobalScope', () => {
    it('omits Global scope radio option when allowGlobalScope is false and renders it when true', () => {
      const htmlDefault = HtmlBuilder.render({ profiles: [] });
      assert.strictEqual(htmlDefault.includes('value="global"'), false);

      const htmlDisabled = HtmlBuilder.render({ profiles: [], allowGlobalScope: false });
      assert.strictEqual(htmlDisabled.includes('value="global"'), false);

      const htmlEnabled = HtmlBuilder.render({ profiles: [], allowGlobalScope: true });
      assert.strictEqual(htmlEnabled.includes('value="global"'), true);
    });
  });
});
