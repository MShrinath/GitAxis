import * as assert from 'assert';
import { PersistentProfileStore } from '../src/profiles/profileStore';
import { classifyProfile, ProfileMatcher } from '../src/profiles/profileMatcher';
import { GitRemote } from '../src/contracts';

describe('ProfileMatcher', () => {
  let store: PersistentProfileStore;
  let matcher: ProfileMatcher;

  beforeEach(async () => {
    store = new PersistentProfileStore();
    matcher = new ProfileMatcher(store);

    await store.create({
      name: 'work',
      git: { name: 'Work User', email: 'work@company.com' },
      github: { username: 'company-org', host: 'github.com' },
      authentication: { type: 'none' },
    });

    await store.create({
      name: 'personal',
      git: { name: 'Personal User', email: 'personal@gmail.com' },
      github: { username: 'my-personal', host: 'github.com' },
      authentication: { type: 'none' },
    });
  });

  it('should recommend associated profile with exact confidence', async () => {
    const work = (await store.list()).find(p => p.name === 'work')!;
    const repoPath = '/workspace/custom-project';
    await store.setAssociation(repoPath, work.id);

    const match = await matcher.match({
      repositoryPath: repoPath,
    });

    assert.strictEqual(match.confidence, 'exact');
    assert.strictEqual(match.recommendedProfileId, work.id);
    assert.deepStrictEqual(match.reasons, ['repository-association']);
  });

  it('should match profile by remote owner and host', async () => {
    const work = (await store.list()).find(p => p.name === 'work')!;
    const remotes: GitRemote[] = [
      {
        name: 'origin',
        host: 'github.com',
        owner: 'company-org',
        repository: 'backend-service',
      },
    ];

    const match = await matcher.match({
      remotes,
    });

    assert.strictEqual(match.confidence, 'high');
    assert.strictEqual(match.recommendedProfileId, work.id);
    assert.ok(match.reasons.includes('remote-owner'));
  });

  it('should match profile by git email', async () => {
    const personal = (await store.list()).find(p => p.name === 'personal')!;

    const match = await matcher.match({
      localGitEmail: 'personal@gmail.com',
    });

    assert.strictEqual(match.recommendedProfileId, personal.id);
    assert.ok(match.reasons.includes('git-email'));
  });

  it('should return none when no match exists', async () => {
    const match = await matcher.match({
      localGitEmail: 'stranger@nowhere.com',
      remotes: [{ name: 'origin', host: 'gitlab.com', owner: 'stranger', repository: 'repo' }],
    });

    assert.strictEqual(match.confidence, 'none');
    assert.deepStrictEqual(match.reasons, ['no-match']);
  });

  it('should escape regex special characters in org wildcards', async () => {
    const orgProfile = await store.create({
      name: 'dot-org',
      git: { name: 'Dot Org User', email: 'dot@my.org.com' },
      github: { host: 'github.com', username: 'dot-org-user', orgs: ['my.org*'] },
      authentication: { type: 'none' },
    });

    // my.org-team should match
    const match1 = await matcher.match({
      remotes: [{ name: 'origin', host: 'github.com', owner: 'my.org-team', repository: 'repo' }],
    });
    assert.strictEqual(match1.recommendedProfileId, orgProfile.id);

    // myxorg should NOT match (unintended match if dot was unescaped)
    const match2 = await matcher.match({
      remotes: [{ name: 'origin', host: 'github.com', owner: 'myxorg', repository: 'repo' }],
    });
    assert.notStrictEqual(match2.recommendedProfileId, orgProfile.id);

    const qmarkProfile = await store.create({
      name: 'qmark-org',
      git: { name: 'QMark User', email: 'qmark@test.com' },
      github: { host: 'github.com', username: 'qmark-user', orgs: ['org?team*'] },
      authentication: { type: 'none' },
    });

    // org?team-1 should match
    const match3 = await matcher.match({
      remotes: [{ name: 'origin', host: 'github.com', owner: 'org?team-1', repository: 'repo' }],
    });
    assert.strictEqual(match3.recommendedProfileId, qmarkProfile.id);

    // orteam-1 should NOT match (unintended match if ? was unescaped quantifier)
    const match4 = await matcher.match({
      remotes: [{ name: 'origin', host: 'github.com', owner: 'orteam-1', repository: 'repo' }],
    });
    assert.notStrictEqual(match4.recommendedProfileId, qmarkProfile.id);
  });

  it('should handle empty store, stale association, confidence boundaries, score cap, and pushHost/pushOwner', async () => {
    const emptyMatcher = new ProfileMatcher(new PersistentProfileStore());
    const emptyResult = await emptyMatcher.match({ localGitEmail: 'work@company.com' });
    assert.strictEqual(emptyResult.confidence, 'none');
    assert.deepStrictEqual(emptyResult.matches, []);

    // Stale association pointing to deleted profile should fall back to normal matching
    await store.setAssociation('/workspace/stale', 'deleted-id');
    const fallback = await matcher.match({
      repositoryPath: '/workspace/stale',
      localGitEmail: 'PERSONAL@GMAIL.COM',
    });
    assert.strictEqual(fallback.confidence, 'low'); // email = 25 (< 35)
    assert.strictEqual(fallback.matches[0].score, 25);

    // Medium boundary: email (25) + name (10) = 35 (>= 35, < 65)
    const medium = await matcher.match({
      localGitEmail: 'work@company.com',
      localGitName: 'Work User',
    });
    assert.strictEqual(medium.confidence, 'medium');
    assert.strictEqual(medium.matches[0].score, 35);

    // High boundary + score cap: host (20) + owner (45) + email (25) + name (10) = 100 -> capped at 99
    const capped = await matcher.match({
      remotes: [{ name: 'fork', host: 'other.com', owner: 'other', pushHost: 'GITHUB.COM', pushOwner: 'COMPANY-ORG' }],
      localGitEmail: 'work@company.com',
      localGitName: 'Work User',
    });
    assert.strictEqual(capped.confidence, 'high');
    assert.strictEqual(capped.matches[0].score, 99);
  });

  it('should classify profiles into work, personal, and active categories', () => {
    assert.strictEqual(classifyProfile(null).category, 'active');
    assert.strictEqual(classifyProfile(undefined).badgeLabel, 'Active');

    const work = classifyProfile({ name: 'Corp', git: { email: 'me@work.co' } });
    assert.strictEqual(work.category, 'work');
    assert.strictEqual(work.isWork, true);
    assert.strictEqual(work.isPersonal, false);
    assert.strictEqual(work.badgeClass, 'badge-info');

    const personal = classifyProfile({ name: 'Personal', git: { email: 'me@gmail.com' } });
    assert.strictEqual(personal.category, 'personal');
    assert.strictEqual(personal.isPersonal, true);
    assert.strictEqual(personal.badgeClass, 'badge-success');

    const neutral = classifyProfile({ name: 'OSS', git: { email: 'oss@example.com' } });
    assert.strictEqual(neutral.category, 'active');
    assert.strictEqual(neutral.icon, '$(account)');
  });
});
