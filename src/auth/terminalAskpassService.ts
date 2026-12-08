import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { ProfileManager } from '../profiles/profileManager';
import { GitProfile } from '../contracts';
import { Platform } from '../utils/platform';
import { logger } from '../utils/logger';

export interface TerminalEnvCollection {
  replace(variable: string, value: string): void;
  delete(variable: string): void;
}

export interface TerminalAskpassOptions {
  storageDir: string;
  askpassJsPath: string;
  nodePath?: string;
  platform?: NodeJS.Platform;
  resolveActiveProfile?: () => Promise<GitProfile | undefined>;
}

const MAX_BODY_BYTES = 8192;

export class TerminalAskpassService {
  private server: http.Server | undefined;
  private port: number | undefined;
  private sessionToken: string | undefined;
  private wrapperPath: string | undefined;
  private startPromise: Promise<void> | undefined;
  private disposed = false;

  private readonly nodePath: string;
  private readonly platform: NodeJS.Platform;

  constructor(
    private readonly profileManager: ProfileManager,
    private readonly envCollection: TerminalEnvCollection,
    private readonly options: TerminalAskpassOptions
  ) {
    this.nodePath = options.nodePath ?? process.execPath;
    this.platform = options.platform ?? process.platform;
  }

  public getPort(): number | undefined {
    return this.port;
  }

  public getWrapperPath(): string | undefined {
    return this.wrapperPath;
  }

  public async start(): Promise<void> {
    if (this.disposed || this.server) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.doStart().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {

    this.sessionToken = crypto.randomBytes(32).toString('hex');
    const wrapperPath = await this.ensureWrapperScript();
    if (this.disposed) {
      this.sessionToken = undefined;
      return;
    }
    this.wrapperPath = wrapperPath;

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch(err => {
        logger.debug(`Terminal askpass request handler error: ${String(err)}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Cache-Control': 'no-store' });
        }
        res.end();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        if (this.disposed) {
          server.close();
          resolve();
          return;
        }
        const addr = server.address() as net.AddressInfo | null;
        if (!addr || typeof addr.port !== 'number') {
          server.close();
          reject(new Error('Failed to bind terminal askpass loopback server'));
          return;
        }
        this.port = addr.port;
        this.server = server;
        resolve();
      });
    });

    if (this.disposed) {
      return;
    }

    await this.syncWithActiveProfile();
  }

  private async resolveEffectiveProfile(): Promise<GitProfile | undefined> {
    if (this.options.resolveActiveProfile) {
      return this.options.resolveActiveProfile();
    }
    return this.profileManager.getActiveProfile();
  }

  public async syncWithActiveProfile(): Promise<void> {
    if (this.disposed || !this.port || !this.sessionToken || !this.wrapperPath) {
      return;
    }

    try {
      const active = await this.resolveEffectiveProfile();
      if (active?.authentication?.type === 'pat') {
        const token = await this.profileManager.getAuthManager().getPatAuth().getToken(active.id);
        if (token) {
          this.envCollection.replace('GIT_ASKPASS', this.wrapperPath);
          this.envCollection.replace('GITAXIS_ASKPASS_PORT', String(this.port));
          this.envCollection.replace('GITAXIS_ASKPASS_TOKEN', this.sessionToken);
          return;
        }
      }
    } catch (err) {
      logger.warn(`Failed to sync terminal askpass environment: ${String(err)}`);
    }

    this.clearEnvVariables();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearEnvVariables();
    this.sessionToken = undefined;
    this.port = undefined;

    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      try {
        srv.close();
        if (typeof (srv as { closeAllConnections?: () => void }).closeAllConnections === 'function') {
          (srv as { closeAllConnections: () => void }).closeAllConnections();
        }
      } catch (err) {
        logger.debug(`Error closing terminal askpass server: ${String(err)}`);
      }
    }
  }

  private clearEnvVariables(): void {
    this.envCollection.delete('GIT_ASKPASS');
    this.envCollection.delete('GITAXIS_ASKPASS_PORT');
    this.envCollection.delete('GITAXIS_ASKPASS_TOKEN');
  }

  private async ensureWrapperScript(): Promise<string> {
    await fs.promises.mkdir(this.options.storageDir, { recursive: true });

    if (this.platform === 'win32') {
      const cmdPath = path.join(this.options.storageDir, 'gitaxis-askpass.cmd');
      const escapeCmd = (val: string) => val.replace(/%/g, '%%').replace(/"/g, '');
      const content = [
        '@echo off',
        'set ELECTRON_RUN_AS_NODE=1',
        `"${escapeCmd(this.nodePath)}" "${escapeCmd(this.options.askpassJsPath)}" "%~1"`,
        '',
      ].join('\r\n');
      await fs.promises.writeFile(cmdPath, content, { encoding: 'utf8' });
      return cmdPath;
    }

    const shPath = path.join(this.options.storageDir, 'gitaxis-askpass.sh');
    const escapeSh = (val: string) => val.replace(/'/g, "'\\''");
    const content = [
      '#!/bin/sh',
      `ELECTRON_RUN_AS_NODE=1 exec '${escapeSh(this.nodePath)}' '${escapeSh(this.options.askpassJsPath)}' "$1"`,
      '',
    ].join('\n');
    await fs.promises.writeFile(shPath, content, { encoding: 'utf8', mode: 0o755 });
    await fs.promises.chmod(shPath, 0o755);
    return shPath;
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    if (!this.sessionToken) {
      return false;
    }
    const header = req.headers['x-gitaxis-token'];
    if (typeof header !== 'string') {
      return false;
    }
    const provided = Buffer.from(header, 'utf8');
    const expected = Buffer.from(this.sessionToken, 'utf8');
    if (provided.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(provided, expected);
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<{ prompt?: unknown } | undefined> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      req.on('data', (chunk: Buffer) => {
        if (settled) {
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          settled = true;
          req.pause();
          reject(new Error('Request body too large'));
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          const parsed = raw ? JSON.parse(raw) : {};
          resolve(parsed);
        } catch {
          resolve(undefined);
        }
      });

      req.on('error', err => {
        if (settled) {
          return;
        }
        settled = true;
        reject(err);
      });
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const noStoreHeaders = { 'Cache-Control': 'no-store' };

    if (req.method !== 'POST' || req.url !== '/askpass') {
      res.writeHead(404, noStoreHeaders);
      res.end();
      return;
    }

    if (!this.isAuthorized(req)) {
      res.writeHead(401, noStoreHeaders);
      res.end();
      return;
    }

    let body: { prompt?: unknown } | undefined;
    try {
      body = await this.readJsonBody(req);
    } catch (err) {
      if (err instanceof Error && err.message === 'Request body too large') {
        res.writeHead(413, { ...noStoreHeaders, Connection: 'close' });
      } else {
        res.writeHead(400, noStoreHeaders);
      }
      res.end();
      return;
    }

    if (!body || typeof body.prompt !== 'string') {
      res.writeHead(400, noStoreHeaders);
      res.end();
      return;
    }

    const prompt = body.prompt;
    const urlMatch = prompt.match(/https?:\/\/[^\s'"]+/i);
    if (!urlMatch) {
      res.writeHead(204, noStoreHeaders);
      res.end();
      return;
    }

    let parsedPromptUrl: URL;
    try {
      parsedPromptUrl = new URL(urlMatch[0].replace(/:+$/, ''));
    } catch {
      res.writeHead(204, noStoreHeaders);
      res.end();
      return;
    }

    const activeProfile = await this.resolveEffectiveProfile();
    if (!activeProfile || activeProfile.authentication?.type !== 'pat') {
      res.writeHead(204, noStoreHeaders);
      res.end();
      return;
    }

    const auth = await this.profileManager.getAuthManager().resolveAuthentication(activeProfile);
    if (auth.type !== 'pat' || !auth.credential) {
      res.writeHead(204, noStoreHeaders);
      res.end();
      return;
    }

    const rawActiveHost = Platform.normalizeGitHubHost(auth.host || activeProfile.github?.host).toLowerCase();
    let normalizedActiveHost = rawActiveHost;
    try {
      normalizedActiveHost = new URL(`${parsedPromptUrl.protocol}//${rawActiveHost}`).host.toLowerCase();
    } catch {
      // Keep rawActiveHost if URL construction fails
    }
    if (parsedPromptUrl.host.toLowerCase() !== normalizedActiveHost) {
      res.writeHead(204, noStoreHeaders);
      res.end();
      return;
    }

    let responseValue: string | undefined;
    if (/^\s*username\b/i.test(prompt)) {
      const username = activeProfile.github?.username?.trim() || 'x-access-token';
      responseValue = username.replace(/[\r\n]/g, '');
    } else if (/^\s*password\b/i.test(prompt)) {
      responseValue = auth.credential.replace(/[\r\n]/g, '');
    }

    if (!responseValue) {
      res.writeHead(204, noStoreHeaders);
      res.end();
      return;
    }

    res.writeHead(200, {
      ...noStoreHeaders,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end(responseValue);
  }
}
