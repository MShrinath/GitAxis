import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AuthManager } from '../src/auth/authManager';
import { SecretStore } from '../src/auth/secretStore';
import { TerminalAskpassService, TerminalEnvCollection } from '../src/auth/terminalAskpassService';
import { GitClient } from '../src/git/gitClient';
import { ProfileManager } from '../src/profiles/profileManager';
import { InMemoryMemento, PersistentProfileStore } from '../src/profiles/profileStore';

const execFileAsync = promisify(execFile);

class MockEnvCollection implements TerminalEnvCollection {
  public readonly vars = new Map<string, string>();

  public replace(variable: string, value: string): void {
    this.vars.set(variable, value);
  }

  public delete(variable: string): void {
    this.vars.delete(variable);
  }
}

function postAskpass(
  port: number,
  body: string,
  headers: Record<string, string> = {},
  method = 'POST',
  reqPath = '/askpass'
): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
          ...headers,
        },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('Terminal GIT_ASKPASS Integration Suite', () => {
  let tempDir: string;
  let secretStore: SecretStore;
  let profileStore: PersistentProfileStore;
  let authManager: AuthManager;
  let gitClient: GitClient;
  let profileManager: ProfileManager;
  let envCollection: MockEnvCollection;
  let service: TerminalAskpassService;

  const askpassJsPath = path.resolve(__dirname, '..', 'dist', 'askpass.js');

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitaxis-askpass-test-'));
    secretStore = new SecretStore();
    profileStore = new PersistentProfileStore(new InMemoryMemento());
    authManager = new AuthManager(secretStore);
    gitClient = new GitClient('git');
    profileManager = new ProfileManager(profileStore, authManager, gitClient);
    envCollection = new MockEnvCollection();
    service = new TerminalAskpassService(profileManager, envCollection, {
      storageDir: tempDir,
      askpassJsPath,
      nodePath: process.execPath,
    });
  });

  afterEach(async () => {
    service.dispose();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('sets GIT_ASKPASS env vars only when active profile has a PAT token', async () => {
    // syncWithActiveProfile() before start() is a no-op
    await service.syncWithActiveProfile();
    assert.strictEqual(envCollection.vars.size, 0);

    await service.start();
    assert.strictEqual(envCollection.vars.has('GIT_ASKPASS'), false);

    const patProfile = await profileManager.createProfile(
      {
        name: 'Personal PAT',
        git: { name: 'Dev User', email: 'dev@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'mshrnth' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_testTokenAlpha1234567890'
    );
    await profileStore.setActive(patProfile.id);
    await service.syncWithActiveProfile();

    assert.strictEqual(envCollection.vars.get('GIT_ASKPASS'), service.getWrapperPath());
    assert.strictEqual(envCollection.vars.get('GITAXIS_ASKPASS_PORT'), String(service.getPort()));
    assert.ok(envCollection.vars.get('GITAXIS_ASKPASS_TOKEN'));

    // Switching to non-PAT profile clears env vars
    const noneProfile = await profileManager.createProfile({
      name: 'No Auth',
      git: { name: 'Dev User', email: 'dev@example.com', scope: 'local' },
      authentication: { type: 'none' },
      source: 'manual',
    });
    await profileStore.setActive(noneProfile.id);
    await service.syncWithActiveProfile();

    assert.strictEqual(envCollection.vars.has('GIT_ASKPASS'), false);
    assert.strictEqual(envCollection.vars.has('GITAXIS_ASKPASS_PORT'), false);
    assert.strictEqual(envCollection.vars.has('GITAXIS_ASKPASS_TOKEN'), false);
  });

  it('does not set GIT_ASKPASS when PAT profile has no stored token', async () => {
    const emptyPat = await profileManager.createProfile({
      name: 'Empty PAT',
      git: { name: 'Dev User', email: 'dev@example.com', scope: 'local' },
      github: { host: 'github.com', username: 'mshrnth' },
      authentication: { type: 'pat' },
      source: 'manual',
    });
    await profileStore.setActive(emptyPat.id);

    await service.start();
    assert.strictEqual(envCollection.vars.has('GIT_ASKPASS'), false);
  });

  it('enforces token authentication, host matching, and prompt classification', async () => {
    const patProfile = await profileManager.createProfile(
      {
        name: 'Work PAT',
        git: { name: 'Work Dev', email: 'work@corp.com', scope: 'local' },
        github: { host: 'git.corp.example.com', username: 'workuser' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_enterpriseSecretToken987654'
    );
    await profileStore.setActive(patProfile.id);
    await service.start();

    const port = service.getPort()!;
    const token = envCollection.vars.get('GITAXIS_ASKPASS_TOKEN')!;

    // Missing or wrong token -> 401
    const unauth = await postAskpass(port, JSON.stringify({ prompt: "Password for 'https://git.corp.example.com': " }));
    assert.strictEqual(unauth.statusCode, 401);

    const wrongToken = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://git.corp.example.com': " }),
      { 'X-GitAxis-Token': 'wrong-token' }
    );
    assert.strictEqual(wrongToken.statusCode, 401);

    const sameLengthWrongToken = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    const sameLenRes = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://git.corp.example.com': " }),
      { 'X-GitAxis-Token': sameLengthWrongToken }
    );
    assert.strictEqual(sameLenRes.statusCode, 401);

    // Wrong method/path -> 404
    const wrongMethod = await postAskpass(port, '', { 'X-GitAxis-Token': token }, 'GET', '/askpass');
    assert.strictEqual(wrongMethod.statusCode, 404);

    const wrongPath = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://git.corp.example.com': " }),
      { 'X-GitAxis-Token': token },
      'POST',
      '/other'
    );
    assert.strictEqual(wrongPath.statusCode, 404);

    // Malformed / invalid JSON body -> 400
    for (const badBody of ['{', '{}', JSON.stringify({ prompt: 123 })]) {
      const badRes = await postAskpass(port, badBody, { 'X-GitAxis-Token': token });
      assert.strictEqual(badRes.statusCode, 400);
    }

    // Exact MAX_BODY_BYTES (8192) succeeds; 8193 returns 413
    const exactPrefix = '{"prompt":"Username for \'https://git.corp.example.com\': ';
    const exactSuffix = '"}';
    const exactMaxBody = exactPrefix + 'a'.repeat(8192 - Buffer.byteLength(exactPrefix + exactSuffix, 'utf8')) + exactSuffix;
    assert.strictEqual(Buffer.byteLength(exactMaxBody, 'utf8'), 8192);
    const atLimit = await postAskpass(port, exactMaxBody, { 'X-GitAxis-Token': token });
    assert.strictEqual(atLimit.statusCode, 200);
    assert.strictEqual(atLimit.body, 'workuser');

    const oneOverBody = exactPrefix + 'a'.repeat(8193 - Buffer.byteLength(exactPrefix + exactSuffix, 'utf8')) + exactSuffix;
    assert.strictEqual(Buffer.byteLength(oneOverBody, 'utf8'), 8193);
    const oneOver = await postAskpass(port, oneOverBody, { 'X-GitAxis-Token': token });
    assert.strictEqual(oneOver.statusCode, 413);
    assert.strictEqual(oneOver.headers['cache-control'], 'no-store');

    // Oversized body (> 8192 bytes, including multi-chunk > 64KB) -> 413 without ECONNRESET
    const oversizedBody = JSON.stringify({ prompt: `Password for 'https://git.corp.example.com': ${'a'.repeat(9000)}` });
    const tooLarge = await postAskpass(port, oversizedBody, { 'X-GitAxis-Token': token });
    assert.strictEqual(tooLarge.statusCode, 413);

    const multiChunkOversized = JSON.stringify({ prompt: `Password for 'https://git.corp.example.com': ${'a'.repeat(300000)}` });
    const tooLargeMultiChunk = await postAskpass(port, multiChunkOversized, { 'X-GitAxis-Token': token });
    assert.strictEqual(tooLargeMultiChunk.statusCode, 413);

    // Non-HTTP prompt (e.g. SSH passphrase) -> 204
    const sshPrompt = await postAskpass(
      port,
      JSON.stringify({ prompt: "Enter passphrase for key '/home/dev/.ssh/id_ed25519': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(sshPrompt.statusCode, 204);
    assert.strictEqual(sshPrompt.body, '');

    // Malformed URL or unrecognized prompt type -> 204
    const badUrlPrompt = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://[::1': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(badUrlPrompt.statusCode, 204);

    const unknownPrompt = await postAskpass(
      port,
      JSON.stringify({ prompt: "Passcode for 'https://git.corp.example.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(unknownPrompt.statusCode, 204);

    // Mismatched host -> 204 (does not leak PAT to github.com when active host is git.corp.example.com)
    const otherHost = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://github.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(otherHost.statusCode, 204);
    assert.strictEqual(otherHost.body, '');

    // Mismatched non-default port on active host -> 204
    const otherPortOnActiveHost = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://git.corp.example.com:8443': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(otherPortOnActiveHost.statusCode, 204);
    assert.strictEqual(otherPortOnActiveHost.body, '');

    // Matching host username & password (including security headers, whitespace/case, and word boundary)
    const userRes = await postAskpass(
      port,
      JSON.stringify({ prompt: "  username for 'https://git.corp.example.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(userRes.statusCode, 200);
    assert.strictEqual(userRes.body, 'workuser');
    assert.strictEqual(userRes.headers['cache-control'], 'no-store');
    assert.strictEqual(userRes.headers['content-type'], 'text/plain; charset=utf-8');

    const passRes = await postAskpass(
      port,
      JSON.stringify({ prompt: "PASSWORD for 'https://workuser@git.corp.example.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(passRes.statusCode, 200);
    assert.strictEqual(passRes.body, 'ghp_enterpriseSecretToken987654');
    assert.strictEqual(passRes.headers['cache-control'], 'no-store');

    const boundaryRes = await postAskpass(
      port,
      JSON.stringify({ prompt: "Username2 for 'https://git.corp.example.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(boundaryRes.statusCode, 204);
    assert.strictEqual(boundaryRes.headers['cache-control'], 'no-store');
  });

  it('dynamically serves updated active profile credentials and stops serving when switched to non-PAT', async () => {
    const p1 = await profileManager.createProfile(
      {
        name: 'PAT 1',
        git: { name: 'One', email: 'one@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'userone' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_tokenOne111111111111111'
    );
    const p2 = await profileManager.createProfile(
      {
        name: 'PAT 2',
        git: { name: 'Two', email: 'two@example.com', scope: 'local' },
        github: { host: 'github.com', username: '' }, // empty github username -> falls back to x-access-token
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_tokenTwo222222222222222'
    );
    const p3 = await profileManager.createProfile({
      name: 'SSH 3',
      git: { name: 'Three', email: 'three@example.com', scope: 'local' },
      authentication: { type: 'ssh' },
      source: 'manual',
    });

    await profileStore.setActive(p1.id);
    await service.start();
    const port = service.getPort()!;
    const token = envCollection.vars.get('GITAXIS_ASKPASS_TOKEN')!;

    let res = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://github.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, 'ghp_tokenOne111111111111111');

    // Switch to PAT 2
    await profileStore.setActive(p2.id);
    await service.syncWithActiveProfile();

    const userRes = await postAskpass(
      port,
      JSON.stringify({ prompt: "Username for 'https://github.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(userRes.statusCode, 200);
    assert.strictEqual(userRes.body, 'x-access-token');

    res = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://github.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, 'ghp_tokenTwo222222222222222');

    // Switch to SSH 3 -> server returns 204 even if old terminal still calls it
    await profileStore.setActive(p3.id);
    await service.syncWithActiveProfile();

    res = await postAskpass(
      port,
      JSON.stringify({ prompt: "Password for 'https://github.com': " }),
      { 'X-GitAxis-Token': token }
    );
    assert.strictEqual(res.statusCode, 204);
  });

  it('executes wrapper script + dist/askpass.js end-to-end as git GIT_ASKPASS subprocess', async function () {
    if (!fs.existsSync(askpassJsPath)) {
      this.skip();
      return;
    }

    const patProfile = await profileManager.createProfile(
      {
        name: 'E2E PAT',
        git: { name: 'E2E Dev', email: 'e2e@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'mshrnth' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_e2eSubprocessToken55555'
    );
    await profileStore.setActive(patProfile.id);
    await service.start();

    const wrapperPath = envCollection.vars.get('GIT_ASKPASS')!;
    const port = envCollection.vars.get('GITAXIS_ASKPASS_PORT')!;
    const token = envCollection.vars.get('GITAXIS_ASKPASS_TOKEN')!;

    const childEnv = {
      ...process.env,
      GITAXIS_ASKPASS_PORT: port,
      GITAXIS_ASKPASS_TOKEN: token,
    };

    const runWrapper = async (prompt: string) => {
      if (process.platform === 'win32') {
        return execFileAsync('cmd.exe', ['/c', wrapperPath, prompt], { env: childEnv, windowsHide: true });
      }
      return execFileAsync(wrapperPath, [prompt], { env: childEnv });
    };

    const userOut = await runWrapper("Username for 'https://github.com': ");
    assert.strictEqual(userOut.stdout.trim(), 'mshrnth');

    const passOut = await runWrapper("Password for 'https://mshrnth@github.com': ");
    assert.strictEqual(passOut.stdout.trim(), 'ghp_e2eSubprocessToken55555');

    // Mismatched host must exit non-zero with empty stdout so Git falls back
    await assert.rejects(async () => {
      await runWrapper("Password for 'https://gitlab.com': ");
    });

    // Helper must reject missing/malformed env vars (including trailing non-digits like `${port}abc`)
    for (const badEnv of [
      { ...process.env, GITAXIS_ASKPASS_TOKEN: token },
      { ...process.env, GITAXIS_ASKPASS_PORT: port },
      { ...process.env, GITAXIS_ASKPASS_PORT: `${port}abc`, GITAXIS_ASKPASS_TOKEN: token },
      { ...process.env, GITAXIS_ASKPASS_PORT: '0', GITAXIS_ASKPASS_TOKEN: token },
      { ...process.env, GITAXIS_ASKPASS_PORT: '65536', GITAXIS_ASKPASS_TOKEN: token },
    ]) {
      await assert.rejects(async () => {
        await execFileAsync(process.execPath, [askpassJsPath, "Password for 'https://github.com': "], {
          env: badEnv,
          windowsHide: true,
        });
      });
    }
  });

  it('does not leak server or env vars if disposed while start() is in flight', async () => {
    const patProfile = await profileManager.createProfile(
      {
        name: 'Race PAT',
        git: { name: 'Race Dev', email: 'race@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'mshrnth' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_raceToken123456'
    );
    await profileStore.setActive(patProfile.id);

    const startPromise = service.start();
    service.dispose();
    await startPromise;

    assert.strictEqual(service.getPort(), undefined);
    assert.strictEqual(envCollection.vars.size, 0);
  });

  it('deduplicates concurrent start() calls without leaking a second server', async () => {
    const patProfile = await profileManager.createProfile(
      {
        name: 'Concurrent PAT',
        git: { name: 'Concurrent Dev', email: 'concurrent@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'mshrnth' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_concurrentToken123'
    );
    await profileStore.setActive(patProfile.id);

    const portReplaceValues: string[] = [];
    const origReplace = envCollection.replace.bind(envCollection);
    envCollection.replace = (variable: string, value: string) => {
      if (variable === 'GITAXIS_ASKPASS_PORT') {
        portReplaceValues.push(value);
      }
      origReplace(variable, value);
    };

    await Promise.all([service.start(), service.start()]);
    assert.strictEqual(portReplaceValues.length, 1);
    assert.strictEqual(portReplaceValues[0], String(service.getPort()));
  });

  it('handles lifecycle idempotency, token deletion, CRLF sanitization, and win32 wrapper escaping', async () => {
    const patProfile = await profileManager.createProfile(
      {
        name: 'Lifecycle PAT',
        git: { name: 'Life Dev', email: 'life@example.com', scope: 'local' },
        github: { host: 'github.com', username: 'user\r\nname' },
        authentication: { type: 'pat' },
        source: 'manual',
      },
      'ghp_token\r\nClean'
    );
    await profileStore.setActive(patProfile.id);

    await service.start();
    const firstPort = service.getPort()!;
    const firstToken = envCollection.vars.get('GITAXIS_ASKPASS_TOKEN')!;

    // Second start() is a no-op
    await service.start();
    assert.strictEqual(service.getPort(), firstPort);
    assert.strictEqual(envCollection.vars.get('GITAXIS_ASKPASS_TOKEN'), firstToken);

    // Strips CR/LF from username & password
    const userRes = await postAskpass(
      firstPort,
      JSON.stringify({ prompt: "Username for 'https://github.com': " }),
      { 'X-GitAxis-Token': firstToken }
    );
    assert.strictEqual(userRes.statusCode, 200);
    assert.strictEqual(userRes.body, 'username');

    const passRes = await postAskpass(
      firstPort,
      JSON.stringify({ prompt: "Password for 'https://github.com': " }),
      { 'X-GitAxis-Token': firstToken }
    );
    assert.strictEqual(passRes.statusCode, 200);
    assert.strictEqual(passRes.body, 'ghp_tokenClean');

    // Deleted token after start -> 204
    await secretStore.deleteAllForProfile(patProfile.id);
    const deletedRes = await postAskpass(
      firstPort,
      JSON.stringify({ prompt: "Password for 'https://github.com': " }),
      { 'X-GitAxis-Token': firstToken }
    );
    assert.strictEqual(deletedRes.statusCode, 204);

    // dispose() clears env vars, is idempotent, and blocks subsequent start/sync
    service.dispose();
    service.dispose();
    assert.strictEqual(service.getPort(), undefined);
    assert.strictEqual(envCollection.vars.size, 0);
    await service.start();
    await service.syncWithActiveProfile();
    assert.strictEqual(service.getPort(), undefined);
    assert.strictEqual(envCollection.vars.size, 0);

    // win32 wrapper escapes % and strips "
    const winDir = path.join(tempDir, 'win-wrapper');
    const winService = new TerminalAskpassService(profileManager, new MockEnvCollection(), {
      storageDir: winDir,
      askpassJsPath: 'C:\\Program Files\\GitAxis\\dist\\askpass.js',
      nodePath: 'C:\\Program Files\\%NODE%\\"node".exe',
      platform: 'win32',
    });
    try {
      await winService.start();
      const cmdContent = await fs.promises.readFile(winService.getWrapperPath()!, 'utf8');
      assert.ok(cmdContent.includes('"C:\\Program Files\\%%NODE%%\\node.exe" "C:\\Program Files\\GitAxis\\dist\\askpass.js" "%~1"'));
    } finally {
      winService.dispose();
    }
  });

  it('generates valid POSIX shell wrapper with escaped paths', async () => {
    const posixDir = path.join(tempDir, "dir with 'quotes' and spaces");
    const posixService = new TerminalAskpassService(profileManager, new MockEnvCollection(), {
      storageDir: posixDir,
      askpassJsPath: '/opt/vscode/extensions/gitaxis/dist/askpass.js',
      nodePath: "/usr/local/bin/node'test",
      platform: 'linux',
    });

    try {
      await posixService.start();
      const wrapperPath = posixService.getWrapperPath()!;
      assert.strictEqual(path.basename(wrapperPath), 'gitaxis-askpass.sh');
      const content = await fs.promises.readFile(wrapperPath, 'utf8');
      assert.ok(content.startsWith('#!/bin/sh\n'));
      assert.ok(content.includes("ELECTRON_RUN_AS_NODE=1 exec '/usr/local/bin/node'\\''test' '/opt/vscode/extensions/gitaxis/dist/askpass.js' \"$1\""));
    } finally {
      posixService.dispose();
    }
  });

  it('authenticates real git subprocess over HTTP using GIT_ASKPASS and host:port matching', async function () {
    if (!fs.existsSync(askpassJsPath)) {
      this.skip();
      return;
    }

    let capturedAuthHeader: string | undefined;
    const mockGitServer = http.createServer((req, res) => {
      if (!req.headers.authorization) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitAxisTest"' });
        res.end();
        return;
      }
      capturedAuthHeader = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
      res.end('001e# service=git-upload-pack\n00000000');
    });

    await new Promise<void>(resolve => mockGitServer.listen(0, '127.0.0.1', resolve));
    const gitPort = (mockGitServer.address() as { port: number }).port;

    try {
      const patProfile = await profileManager.createProfile(
        {
          name: 'Local Git Server PAT',
          git: { name: 'Local Dev', email: 'local@example.com', scope: 'local' },
          github: { host: `127.0.0.1:${gitPort}`, username: 'mshrnth' },
          authentication: { type: 'pat' },
          source: 'manual',
        },
        'ghp_realGitSubprocessToken999'
      );
      await profileStore.setActive(patProfile.id);
      await service.start();

      const wrapperPath = envCollection.vars.get('GIT_ASKPASS')!;
      const port = envCollection.vars.get('GITAXIS_ASKPASS_PORT')!;
      const token = envCollection.vars.get('GITAXIS_ASKPASS_TOKEN')!;

      await execFileAsync(
        'git',
        ['-c', 'credential.helper=', 'ls-remote', `http://127.0.0.1:${gitPort}/mshrnth/repo.git`],
        {
          env: {
            ...process.env,
            GIT_ASKPASS: wrapperPath,
            GITAXIS_ASKPASS_PORT: port,
            GITAXIS_ASKPASS_TOKEN: token,
            GIT_TERMINAL_PROMPT: '0',
          },
          windowsHide: true,
        }
      );

      const expectedBasic = `Basic ${Buffer.from('mshrnth:ghp_realGitSubprocessToken999', 'utf8').toString('base64')}`;
      assert.strictEqual(capturedAuthHeader, expectedBasic);

      // Unquoted prompt with trailing colon on host:port URL must still match, and mismatched port/host must return 204
      const askPort = service.getPort()!;
      const askToken = envCollection.vars.get('GITAXIS_ASKPASS_TOKEN')!;
      const unquotedRes = await postAskpass(
        askPort,
        JSON.stringify({ prompt: `Password for http://127.0.0.1:${gitPort}:` }),
        { 'X-GitAxis-Token': askToken }
      );
      assert.strictEqual(unquotedRes.statusCode, 200);
      assert.strictEqual(unquotedRes.body, 'ghp_realGitSubprocessToken999');

      const wrongPortRes = await postAskpass(
        askPort,
        JSON.stringify({ prompt: `Password for 'http://127.0.0.1:${gitPort + 1}': ` }),
        { 'X-GitAxis-Token': askToken }
      );
      assert.strictEqual(wrongPortRes.statusCode, 204);

      const noPortRes = await postAskpass(
        askPort,
        JSON.stringify({ prompt: "Password for 'http://127.0.0.1': " }),
        { 'X-GitAxis-Token': askToken }
      );
      assert.strictEqual(noPortRes.statusCode, 204);
    } finally {
      mockGitServer.close();
    }
  });
});
