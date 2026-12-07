import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

const Module = require('module');
if (!require.cache['vscode']) {
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request: string, parent: any, isMain: boolean, options: any) {
    if (request === 'vscode') {
      return 'vscode';
    }
    return origResolve.call(this, request, parent, isMain, options);
  };
  require.cache['vscode'] = {
    id: 'vscode',
    filename: 'vscode',
    loaded: true,
    exports: {
      window: {
        showInformationMessage: async () => undefined,
        showErrorMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
        withProgress: async (_opt: any, task: any) => task(),
        createStatusBarItem: () => ({ show: () => {}, hide: () => {}, dispose: () => {} }),
        onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
        registerWebviewViewProvider: () => ({ dispose: () => {} }),
      },
      commands: {
        registerCommand: () => ({ dispose: () => {} }),
        executeCommand: async () => undefined,
      },
      workspace: {
        workspaceFolders: [],
        getConfiguration: () => ({ get: () => undefined }),
        onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
      },
      Uri: {
        file: (f: string) => ({ toString: () => f, fsPath: f }),
        parse: (str: string) => ({ toString: () => str }),
        joinPath: (base: any, ...segments: string[]) => ({ toString: () => `${base}/${segments.join('/')}` }),
      },
      env: {
        openExternal: async () => true,
      },
      ProgressLocation: { Notification: 1 },
      StatusBarAlignment: { Left: 1, Right: 2 },
    },
  } as any;
}

import { Validation } from '../src/utils/validation';
import { Platform } from '../src/utils/platform';
import { InMemoryMemento, PersistentProfileStore } from '../src/profiles/profileStore';
import { FolderRuleManager } from '../src/profiles/folderRuleManager';
import { GitHubCliDiscovery } from '../src/discovery/githubCliDiscovery';
import { OperationManager } from '../src/operations/operationManager';
import { OperationSafetyChecker } from '../src/operations/safety';
import { AuthManager } from '../src/auth/authManager';
import { SecretStore } from '../src/auth/secretStore';
import { GitClient } from '../src/git/gitClient';
import { ProfileManager } from '../src/profiles/profileManager';
import { RepositoryDiscovery } from '../src/discovery/repositoryDiscovery';
import { SidebarViewProvider } from '../src/webview/sidebarView';
import { HtmlBuilder } from '../src/webview/html';
import { TerminalAskpassService } from '../src/auth/terminalAskpassService';
import { GitHubClient } from '../src/github/githubClient';
import { GitProfile } from '../src/contracts';

describe('Audit Remediation Round 2 Suite', () => {
  describe('F-06: OperationManager & SafetyChecker handle optional target/input', () => {
    it('should not throw in assessSafety or validate when target and input are undefined', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const gitClient = new GitClient('git');
      const authManager = new AuthManager(new SecretStore());
      const pm = new ProfileManager(store, authManager, gitClient);
      const opManager = new OperationManager(pm, gitClient);

      const op = { id: 'op_1', type: 'git.status' } as any;
      const safety = OperationSafetyChecker.assessSafety(op);
      assert.strictEqual(safety.safety, 'read-only');
      assert.strictEqual(safety.confirmation.required, false);

      const val = await opManager.validate(op);
      assert.strictEqual(val.valid, true);
      assert.strictEqual(val.errors.length, 0);
    });
  });

  describe('F-05: SSH -F and arbitrary option injection prevention', () => {
    it('should reject -F without space and arbitrary ssh flags while allowing safe ssh -i', () => {
      assert.strictEqual(Validation.isValidSshKeyPath('id_rsa -F/tmp/evil_config'), false);
      assert.strictEqual(Validation.isValidSshKeyPath('id_rsa -F /tmp/evil_config'), false);
      assert.strictEqual(Validation.isValidSshKeyPath('ssh -F/tmp/evil_config -i ~/.ssh/id_rsa'), false);
      assert.strictEqual(Validation.isValidSshKeyPath('ssh -S /tmp/sock -i ~/.ssh/id_rsa'), false);
      assert.strictEqual(Validation.isValidSshKeyPath('ssh -i ~/.ssh/id_rsa -o ProxyCommand=calc'), false);
      assert.strictEqual(Validation.isValidSshKeyPath('ssh -i /path/to/key -o IdentitiesOnly=yes'), true);
      assert.throws(() => Platform.resolveSshCommand('ssh -F/tmp/evil -i ~/.ssh/id_rsa'), /Invalid SSH key path/);
    });
  });

  describe('F-04 & F-15: Host validation, username sanitization, and stale include pruning', () => {
    it('should reject invalid github.host in PersistentProfileStore create and update', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      await assert.rejects(
        () =>
          store.create({
            name: 'Bad Host',
            git: { name: 'Dev', email: 'dev@example.com' },
            github: { host: 'github.com"\n[core]\nfoo=bar', username: 'dev' },
            authentication: { type: 'none', source: 'user-input' },
          }),
        /Invalid GitHub host/
      );

      const created = await store.create({
        name: 'Good Host',
        git: { name: 'Dev', email: 'dev@example.com' },
        github: { host: 'github.com', username: 'dev' },
        authentication: { type: 'none', source: 'user-input' },
      });

      await assert.rejects(
        () => store.update(created.id, { github: { host: '-evil.host', username: 'dev' } }),
        /Invalid GitHub host/
      );
    });

    it('should sanitize github.username in FolderRuleManager fallback gitconfig', () => {
      const frm = new FolderRuleManager(os.tmpdir());
      const profile: GitProfile = {
        id: 'prof_inject',
        name: 'InjectTest',
        git: { name: 'Dev', email: 'dev@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'user\n[core]\n\tfsmonitor = evil' },
        authentication: { type: 'none', source: 'user-input' },
        metadata: { source: 'manual', imported: false },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const cfg = frm.generateProfileGitConfig(profile);
      assert.strictEqual(/\r?\n\[core\]/.test(cfg), false);
      assert.strictEqual(/\r?\n\s*fsmonitor/.test(cfg), false);
    });

    it('should prune stale .gitconfig include files in applyIncludeIfRules', async () => {
      const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitaxis-frm-'));
      try {
        const frm = new FolderRuleManager(tmpHome);
        const profilesDir = path.join(tmpHome, '.gitaxis', 'profiles');
        await fs.promises.mkdir(profilesDir, { recursive: true });
        const staleFile = path.join(profilesDir, 'stale-deleted.gitconfig');
        await fs.promises.writeFile(staleFile, '# stale\n', 'utf8');

        const activeProfile: GitProfile = {
          id: 'prof_active_1',
          name: 'Active',
          git: { name: 'Dev', email: 'dev@example.com', scope: 'local' },
          authentication: { type: 'none', source: 'user-input' },
          metadata: { source: 'manual', imported: false },
          folderRules: ['~/work/'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        await frm.applyIncludeIfRules([activeProfile]);
        assert.strictEqual(fs.existsSync(staleFile), false);
        assert.strictEqual(fs.existsSync(frm.getProfileConfigPath(activeProfile)), true);
      } finally {
        await fs.promises.rm(tmpHome, { recursive: true, force: true });
      }
    });
  });

  describe('F-07: GitHubCliDiscovery multi-account and GHES parsing', () => {
    it('should parse multiple hosts and accounts even from partial-failure output', () => {
      const output = [
        'github.com',
        '  \u2713 Logged in to github.com account work-user (keyring)',
        '  - Active account: true',
        '  \u2713 Logged in to github.com account personal-user (keyring)',
        '  - Active account: false',
        'git.enterprise.internal',
        '  \u2713 Logged in to git.enterprise.internal account ent-dev (keyring)',
        '  - Active account: true',
        '  X Failed to log in to git.enterprise.internal account expired-user (token expired)',
      ].join('\n');

      const accounts = GitHubCliDiscovery.parseAuthStatusOutput(output);
      assert.strictEqual(accounts.length, 3);
      assert.deepStrictEqual(accounts[0], {
        host: 'github.com',
        username: 'work-user',
        active: true,
        authStatusOk: true,
      });
      assert.deepStrictEqual(accounts[1], {
        host: 'github.com',
        username: 'personal-user',
        active: false,
        authStatusOk: true,
      });
      assert.deepStrictEqual(accounts[2], {
        host: 'git.enterprise.internal',
        username: 'ent-dev',
        active: true,
        authStatusOk: true,
      });
    });
  });

  describe('F-09 & F-10: ProfileManager switch cancellation & delete cleanup', () => {
    it('should NOT reject previous PAT credential if confirmGlobalChange cancels switch', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const authManager = new AuthManager(new SecretStore());
      let rejected = false;
      const mockGitClient = {
        resolveRepositoryRoot: async () => undefined,
        rejectCredential: async () => {
          rejected = true;
        },
        setGlobalConfig: async () => {},
        getGlobalConfig: async () => undefined,
        setLocalConfig: async () => {},
        unsetLocalConfig: async () => {},
      } as unknown as GitClient;

      const pm = new ProfileManager(store, authManager, mockGitClient);
      const p1 = await pm.createProfile({
        name: 'PAT 1',
        git: { name: 'U1', email: 'u1@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'u1' },
        authentication: { type: 'pat', source: 'vs-code-secret-storage' },
      });
      await store.setActive(p1.id);

      const p2 = await pm.createProfile({
        name: 'Global 2',
        git: { name: 'U2', email: 'u2@example.com', scope: 'global' },
        authentication: { type: 'none', source: 'user-input' },
      });

      await assert.rejects(() => pm.switchProfile(p2.id, undefined, async () => false), /cancelled/);
      assert.strictEqual(rejected, false);
    });

    it('should clean up per-repo credential helper and username when deleting associated profile', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const authManager = new AuthManager(new SecretStore());
      const unsetCalls: Array<{ repo: string; key: string }> = [];
      const rejectCwds: Array<string | undefined> = [];

      const mockGitClient = {
        resolveRepositoryRoot: async (p?: string) => p,
        rejectCredential: async (_cred: any, opts?: any) => {
          rejectCwds.push(opts?.cwd);
        },
        unsetLocalConfig: async (repo: string, key: string) => {
          unsetCalls.push({ repo, key });
        },
      } as unknown as GitClient;

      const pm = new ProfileManager(store, authManager, mockGitClient);
      const p = await pm.createProfile({
        name: 'Assoc PAT',
        git: { name: 'Dev', email: 'dev@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'dev' },
        authentication: { type: 'pat', source: 'vs-code-secret-storage' },
      });
      await store.setAssociation('C:/repos/app1', p.id);

      await pm.deleteProfile(p.id);
      assert.ok(rejectCwds.some(c => c?.toLowerCase() === 'c:/repos/app1'));
      assert.ok(unsetCalls.some(c => c.repo.toLowerCase() === 'c:/repos/app1' && c.key === 'credential.https://github.com.helper'));
      assert.ok(unsetCalls.some(c => c.repo.toLowerCase() === 'c:/repos/app1' && c.key === 'credential.https://github.com.username'));
    });
  });

  describe('F-11: TerminalAskpassService :443 host normalization', () => {
    it('should match activeHost github.com:443 against https://github.com/org/repo.git', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const secretStore = new SecretStore();
      const authManager = new AuthManager(secretStore);
      const pm = new ProfileManager(store, authManager, new GitClient('git'));

      const p = await pm.createProfile({
        name: 'Port 443 PAT',
        git: { name: 'Dev', email: 'dev@example.com', scope: 'local' },
        github: { host: 'github.com:443', username: 'dev443' },
        authentication: { type: 'pat', source: 'vs-code-secret-storage' },
      });
      await authManager.getPatAuth().setToken(p.id, 'ghp_testtoken443');
      await store.setActive(p.id);

      const envMap = new Map<string, { value: string }>();
      const mockEnvCol = {
        replace: (k: string, v: string) => envMap.set(k, { value: v }),
        delete: (k: string) => envMap.delete(k),
      } as any;

      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitaxis-askpass-443-'));
      const svc = new TerminalAskpassService(pm, mockEnvCol, {
        storageDir: tmpDir,
        askpassJsPath: path.join(tmpDir, 'askpass.js'),
      });

      try {
        await svc.start();
        const port = envMap.get('GITAXIS_ASKPASS_PORT')?.value;
        const token = envMap.get('GITAXIS_ASKPASS_TOKEN')?.value;
        assert.ok(port && token);

        const res = await fetch(`http://127.0.0.1:${port}/askpass`, {
          method: 'POST',
          headers: {
            'x-gitaxis-token': token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: "Password for 'https://github.com/org/repo.git':" }),
        });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(await res.text(), 'ghp_testtoken443');
      } finally {
        svc.dispose();
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('F-02, F-03, F-08: Webview auth types, DOM XSS prevention, and verifyProfile status sync', () => {
    it('should include github-cli and credential-manager in HtmlBuilder auth selector', () => {
      const html = HtmlBuilder.render({
        profiles: [],
        discoveredAccounts: [],
      });
      assert.ok(html.includes('<option value="github-cli">'));
      assert.ok(html.includes('<option value="credential-manager">'));
    });

    it('should preserve github-cli and credential-manager in SidebarViewProvider form create/update', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const authManager = new AuthManager(new SecretStore());
      const pm = new ProfileManager(store, authManager, new GitClient('git'));
      const provider = new SidebarViewProvider({} as any, pm, new RepositoryDiscovery(new GitClient('git')));

      const posted: any[] = [];
      let messageHandler: ((msg: any) => Promise<void>) | undefined;
      (provider as any).view = {
        webview: {
          html: '',
          options: {},
          onDidReceiveMessage: (fn: any) => {
            messageHandler = fn;
            return { dispose: () => {} };
          },
          postMessage: (m: any) => {
            posted.push(m);
            return Promise.resolve(true);
          },
          asWebviewUri: (u: any) => u,
          cspSource: 'https://test',
        },
      };
      provider.resolveWebviewView((provider as any).view, {} as any, {} as any);

      await messageHandler!({
        command: 'createProfileFromForm',
        data: {
          name: 'GH CLI Profile',
          gitName: 'Dev',
          gitEmail: 'dev@example.com',
          githubUsername: 'dev-gh',
          host: 'github.com',
          authType: 'github-cli',
          scope: 'local',
        },
      });

      const profiles = await pm.getProfiles();
      assert.strictEqual(profiles.length, 1);
      assert.strictEqual(profiles[0].authentication.type, 'github-cli');

      await messageHandler!({
        command: 'updateProfileFromForm',
        data: {
          id: profiles[0].id,
          name: 'GCM Profile',
          gitName: 'Dev',
          gitEmail: 'dev@example.com',
          githubUsername: 'dev-gh',
          host: 'github.com',
          authType: 'credential-manager',
          scope: 'local',
        },
      });

      const updated = await pm.getProfile(profiles[0].id);
      assert.strictEqual(updated?.authentication.type, 'credential-manager');
    });

    it('should post verificationStatuses when verifyProfile runs', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const authManager = new AuthManager(new SecretStore());
      const pm = new ProfileManager(store, authManager, new GitClient('git'));
      const p = await pm.createProfile({
        name: 'Verify Test',
        git: { name: 'Dev', email: 'dev@example.com' },
        github: { host: 'github.com', username: 'dev' },
        authentication: { type: 'none', source: 'user-input' },
      });

      const mockVerifier = {
        verifyProfile: async () => ({
          success: true,
          status: 'verified',
          login: 'dev',
          message: 'Authenticated as @dev',
        }),
      } as any;

      const provider = new SidebarViewProvider({} as any, pm, new RepositoryDiscovery(new GitClient('git')), undefined, undefined, mockVerifier);
      const posted: any[] = [];
      let messageHandler: ((msg: any) => Promise<void>) | undefined;
      (provider as any).view = {
        webview: {
          html: '',
          options: {},
          onDidReceiveMessage: (fn: any) => {
            messageHandler = fn;
            return { dispose: () => {} };
          },
          postMessage: (m: any) => {
            posted.push(m);
            return Promise.resolve(true);
          },
          asWebviewUri: (u: any) => u,
          cspSource: 'https://test',
        },
      };
      provider.resolveWebviewView((provider as any).view, {} as any, {} as any);
      await new Promise(r => setTimeout(r, 10));

      await messageHandler!({ command: 'verifyProfile', profileId: p.id });
      const statusMsg = posted.filter(m => m.command === 'verificationStatuses').pop();
      assert.ok(statusMsg, 'Expected verificationStatuses message after verifyProfile');
      assert.strictEqual(statusMsg.statuses[p.id].status, 'verified');
    });

    it('media/main.js should escape HTML in verifyTokenResult/testSshResult and preserve github-cli on edit', () => {
      const mainJsPath = path.resolve(__dirname, '../media/main.js');
      const code = fs.readFileSync(mainJsPath, 'utf8');

      const elements = new Map<string, any>();
      const makeEl = (id: string) => {
        const el: any = {
          id,
          value: '',
          textContent: '',
          innerText: '',
          innerHTML: '',
          placeholder: '',
          disabled: false,
          style: {},
          children: [] as any[],
          classList: {
            add: () => {},
            remove: () => {},
          },
          scrollIntoView: () => {},
          focus: () => {},
          replaceChildren: (...nodes: any[]) => {
            el.children = nodes;
          },
        };
        elements.set(id, el);
        return el;
      };

      const ids = [
        'gitaxis-profiles',
        'gitaxis-discovered',
        'form-profile-id',
        'form-name',
        'form-git-name',
        'form-git-email',
        'form-gh-user',
        'form-host',
        'form-pat',
        'form-ssh-key',
        'form-auth-type',
        'form-group-pat',
        'form-group-ssh',
        'pat-verify-status',
        'ssh-verify-status',
        'btn-verify-pat',
        'btn-verify-ssh',
        'form-title',
        'form-submit-btn',
        'profile-form-section',
        'form-error-msg',
      ];
      ids.forEach(makeEl);
      elements.get('gitaxis-profiles').textContent = JSON.stringify([
        {
          id: 'p_ghcli',
          name: 'CLI Profile',
          git: { name: 'Dev', email: 'dev@example.com', scope: 'local' },
          github: { host: 'github.com', username: 'dev' },
          authentication: { type: 'github-cli' },
        },
      ]);

      let messageListener: ((evt: any) => void) | undefined;
      let clickListener: ((evt: any) => void) | undefined;

      const sandbox: any = {
        acquireVsCodeApi: () => ({ postMessage: () => {} }),
        document: {
          getElementById: (id: string) => elements.get(id) || null,
          querySelector: () => null,
          createElement: (tag: string) => ({ tag, className: '', textContent: '' }),
          addEventListener: (evt: string, fn: any) => {
            if (evt === 'click') clickListener = fn;
          },
        },
        window: {
          addEventListener: (evt: string, fn: any) => {
            if (evt === 'message') messageListener = fn;
          },
        },
      };

      vm.runInNewContext(code, sandbox);
      assert.ok(messageListener, 'message listener registered');
      assert.ok(clickListener, 'click listener registered');

      // Test XSS payload in verifyTokenResult
      messageListener!({
        data: {
          command: 'verifyTokenResult',
          success: false,
          message: '<img src=x onerror=alert(1)>',
        },
      });
      const patStatus = elements.get('pat-verify-status');
      assert.strictEqual(patStatus.innerHTML, '');
      assert.strictEqual(patStatus.children.length, 1);
      assert.strictEqual(patStatus.children[0].textContent, '<img src=x onerror=alert(1)>');

      // Test XSS payload in testSshResult
      messageListener!({
        data: {
          command: 'testSshResult',
          success: true,
          login: 'user',
          message: '<svg onload=alert(1)>',
        },
      });
      const sshStatus = elements.get('ssh-verify-status');
      assert.strictEqual(sshStatus.innerHTML, '');
      assert.strictEqual(sshStatus.children.length, 1);
      assert.strictEqual(sshStatus.children[0].textContent, '<svg onload=alert(1)>');

      // Test editProfile preserves github-cli
      clickListener!({
        target: {
          closest: () => ({
            getAttribute: (attr: string) => (attr === 'data-action' ? 'editProfile' : 'p_ghcli'),
          }),
        },
      });
      assert.strictEqual(elements.get('form-auth-type').value, 'github-cli');
    });
  });

  describe('F-17 & F-18: GitHubClient whitespace owner & error sanitization', () => {
    it('should route whitespace-only owner in createRepository to /user/repos', async () => {
      const originalFetch = globalThis.fetch;
      let requestedUrl = '';
      globalThis.fetch = (async (url: any) => {
        requestedUrl = String(url);
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              id: 1,
              name: 'my-repo',
              full_name: 'dev/my-repo',
              private: false,
              html_url: 'https://github.com/dev/my-repo',
              clone_url: 'https://github.com/dev/my-repo.git',
              ssh_url: 'git@github.com:dev/my-repo.git',
            }),
        } as any;
      }) as any;

      try {
        const client = new GitHubClient({
          auth: { type: 'pat', credential: 'ghp_secret123', host: 'github.com', username: 'dev' },
        });
        await client.createRepository('my-repo', 'desc', false, '   ');
        assert.strictEqual(requestedUrl, 'https://api.github.com/user/repos');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should sanitize tokens from GitHubClient HTTP error messages', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        return {
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ message: 'Bad token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456' }),
        } as any;
      }) as any;

      try {
        const client = new GitHubClient({
          auth: { type: 'pat', credential: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', host: 'github.com' },
        });
        await assert.rejects(
          () => client.listRepositories(),
          (err: Error) => !err.message.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456') && err.message.includes('[REDACTED]')
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Round 2 Review Fixes: Platform.resolveSshCommand & same-target PAT switch', () => {
    it('should handle uppercase SSH, multiple spaces, and -oIdentitiesOnly=yes in Platform.resolveSshCommand', () => {
      assert.strictEqual(
        Platform.resolveSshCommand('SSH -i /path/to/key'),
        'SSH -i /path/to/key -o IdentitiesOnly=yes'
      );
      assert.strictEqual(
        Platform.resolveSshCommand('ssh  -i /path/to/key'),
        'ssh  -i /path/to/key -o IdentitiesOnly=yes'
      );
      assert.strictEqual(
        Platform.resolveSshCommand('ssh -i /path/to/key -oIdentitiesOnly=yes'),
        'ssh -i /path/to/key -oIdentitiesOnly=yes'
      );
    });

    it('should not reject newly approved PAT credential when switching between two PAT profiles for the same host and username', async () => {
      const store = new PersistentProfileStore(new InMemoryMemento());
      const secretStore = new SecretStore();
      const authManager = new AuthManager(secretStore);
      const calls: string[] = [];

      const mockGit = {
        resolveRepositoryRoot: async (p?: string) => p,
        setLocalConfig: async () => {},
        setGlobalConfig: async () => {},
        unsetLocalConfig: async () => {},
        unsetGlobalConfig: async () => {},
        getCredentialHelperForUrl: async () => 'manager',
        getSystemCredentialHelper: async () => 'manager',
        approveCredential: async () => {
          calls.push('approve');
        },
        rejectCredential: async () => {
          calls.push('reject');
        },
        getRemotes: async () => [],
      } as any;

      const pm = new ProfileManager(store, authManager, mockGit);
      const p1 = await pm.createProfile(
        {
          name: 'PAT One',
          git: { name: 'Alice', email: 'alice@example.com', scope: 'local' },
          github: { host: 'github.com', username: 'alice' },
          authentication: { type: 'pat', source: 'vs-code-secret-storage' },
        },
        'ghp_token_one_1234567890'
      );
      const p2 = await pm.createProfile(
        {
          name: 'PAT Two',
          git: { name: 'Alice', email: 'alice@example.com', scope: 'local' },
          github: { host: 'github.com', username: 'alice' },
          authentication: { type: 'pat', source: 'vs-code-secret-storage' },
        },
        'ghp_token_two_1234567890'
      );

      await pm.switchProfile(p1.id, 'C:/repos/demo');
      calls.length = 0;

      await pm.switchProfile(p2.id, 'C:/repos/demo');
      assert.deepStrictEqual(calls, ['approve']);
    });
  });
});
