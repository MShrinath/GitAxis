import { execFile } from 'child_process';
import { promisify } from 'util';
import { GitHubCliAccountInfo, GitHubCliDiscoveryInfo } from '../contracts';

const execFileAsync = promisify(execFile);

export class GitHubCliDiscovery {
  public async detect(): Promise<GitHubCliDiscoveryInfo> {
    try {
      const { stdout: versionOut } = await execFileAsync('gh', ['--version'], { timeout: 3000, windowsHide: true });
      const version = versionOut.split('\n')[0]?.trim();

      const accounts = await this.detectAccounts();

      return {
        found: true,
        version,
        accounts,
      };
    } catch {
      return {
        found: false,
        accounts: [],
      };
    }
  }

  public static parseAuthStatusOutput(output: string): GitHubCliAccountInfo[] {
    const accounts: GitHubCliAccountInfo[] = [];
    const lines = output.split(/\r?\n/);

    let currentHost = 'github.com';
    let lastAccount: GitHubCliAccountInfo | undefined;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (/Failed to log in/i.test(line)) {
        lastAccount = undefined;
        continue;
      }

      const hostMatch = /Logged in to ([a-zA-Z0-9\.\-:]+)/i.exec(line);
      if (hostMatch) {
        currentHost = hostMatch[1];
      } else {
        const bareHostMatch = /^([a-zA-Z0-9.-]+\.[a-zA-Z0-9.-]+)$/.exec(line);
        if (bareHostMatch) {
          currentHost = bareHostMatch[1];
        }
      }

      const accountMatch = /account ([a-zA-Z0-9\-_]+)/i.exec(line);
      if (accountMatch) {
        const username = accountMatch[1];
        const isActive = line.includes('Active account: true') || (!line.includes('Active account: false') && line.includes('\u2713'));
        const info: GitHubCliAccountInfo = {
          host: currentHost,
          username,
          active: isActive,
          authStatusOk: true,
        };
        accounts.push(info);
        lastAccount = info;
      } else if (lastAccount) {
        const activeMatch = /Active account:\s*(true|false)/i.exec(line);
        if (activeMatch) {
          lastAccount.active = activeMatch[1].toLowerCase() === 'true';
        }
      }
    }

    return accounts;
  }

  public async detectAccounts(): Promise<GitHubCliAccountInfo[]> {
    try {
      const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status'], { timeout: 5000, windowsHide: true });
      return GitHubCliDiscovery.parseAuthStatusOutput(`${stdout}\n${stderr}`);
    } catch (err: unknown) {
      // gh auth status exits with code 1 if any account/host is not logged in or expired,
      // while still outputting valid accounts for other hosts/accounts.
      const errObj = err as { stderr?: string; stdout?: string };
      const output = `${errObj.stdout || ''}\n${errObj.stderr || ''}`;
      return GitHubCliDiscovery.parseAuthStatusOutput(output);
    }
  }
}
