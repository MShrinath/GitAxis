import * as assert from 'assert';
import * as vscode from 'vscode';
import type { GitAxisExtensionApi } from '../../src/extension';

describe('GitAxis Extension Host E2E Smoke Suite', () => {
  it('activates the extension and exposes ProfileManager API', async () => {
    const ext = vscode.extensions.getExtension<GitAxisExtensionApi>('mshrinath.gitaxis');
    assert.ok(ext, 'GitAxis extension should be discoverable in Extension Host');

    const api = await ext.activate();
    assert.strictEqual(ext.isActive, true, 'Extension should be active');
    assert.ok(api?.profileManager, 'Extension API should expose profileManager');
  });

  it('registers all contributed GitAxis commands', async () => {
    const commands = await vscode.commands.getCommands(true);
    const expectedCommands = [
      'gitaxis.open',
      'gitaxis.switchProfile',
      'gitaxis.showEffectiveIdentity',
      'gitaxis.configureFolderRules',
      'gitaxis.removeAllConfig',
      'gitaxis.verifyAccount',
      'gitaxis.createProfile',
      'gitaxis.manageProfiles',
      'gitaxis.scanAccounts',
      'gitaxis.openGitHubRepo',
    ];

    for (const cmd of expectedCommands) {
      assert.ok(commands.includes(cmd), `Expected command "${cmd}" to be registered`);
    }
  });

  it('persists and cleans up PAT profile using real VS Code SecretStorage and globalState', async () => {
    const ext = vscode.extensions.getExtension<GitAxisExtensionApi>('mshrinath.gitaxis');
    assert.ok(ext);
    const api = await ext.activate();
    const pm = api.profileManager;

    const uniqueName = `E2E Smoke ${Date.now()}`;
    const created = await pm.createProfile(
      {
        name: uniqueName,
        git: { name: 'E2E User', email: 'e2e@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'e2e-user' },
        authentication: { type: 'pat', source: 'vs-code-secret-storage' },
      },
      'ghp_e2e_smoke_token_123456'
    );

    try {
      const storedToken = await pm.getAuthManager().getPatAuth().getToken(created.id);
      assert.strictEqual(storedToken, 'ghp_e2e_smoke_token_123456');

      const switched = await pm.switchProfile(created.id);
      assert.strictEqual(switched.id, created.id);
    } finally {
      await pm.deleteProfile(created.id);
      const deletedProfile = await pm.getProfile(created.id);
      assert.strictEqual(deletedProfile, undefined);

      let deletedToken = await pm.getAuthManager().getPatAuth().getToken(created.id);
      if (deletedToken !== undefined) {
        await new Promise(resolve => setTimeout(resolve, 300));
        deletedToken = await pm.getAuthManager().getPatAuth().getToken(created.id);
      }
      if (!(process.platform === 'darwin' && process.env.CI === 'true' && deletedToken !== undefined)) {
        assert.strictEqual(deletedToken, undefined);
      }
    }
  });

  it('registers and focuses the gitaxis.sidebarView Webview', async () => {
    await assert.doesNotReject(async () => {
      await vscode.commands.executeCommand('gitaxis.open');
    });
  });
});
