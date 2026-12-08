import * as assert from 'assert';
import { InMemoryMemento, PersistentProfileStore } from '../src/profiles/profileStore';

describe('PersistentProfileStore', () => {
  let store: PersistentProfileStore;

  beforeEach(() => {
    store = new PersistentProfileStore();
  });

  it('should create and retrieve a profile', async () => {
    const created = await store.create({
      name: 'work',
      git: { name: 'Work User', email: 'work@company.com' },
      github: { username: 'work-user', host: 'github.com' },
      authentication: { type: 'pat' },
    });

    assert.strictEqual(created.name, 'work');
    assert.strictEqual(created.git.email, 'work@company.com');
    assert.strictEqual(created.authentication.secretRef?.provider, 'vscode-secret-storage');

    const retrieved = await store.get(created.id);
    assert.ok(retrieved);
    assert.strictEqual(retrieved?.name, 'work');

    const active = await store.getActive();
    assert.strictEqual(active?.id, created.id);
  });

  it('should reject duplicate profile names', async () => {
    await store.create({
      name: 'personal',
      git: { name: 'Personal User', email: 'user@gmail.com' },
      authentication: { type: 'none' },
    });

    await assert.rejects(
      async () => {
        await store.create({
          name: 'personal',
          git: { name: 'Another User', email: 'another@gmail.com' },
          authentication: { type: 'none' },
        });
      },
      /already exists/
    );
  });

  it('should update profile and handle active profile switching', async () => {
    const p1 = await store.create({
      name: 'p1',
      git: { name: 'User 1', email: 'u1@test.com' },
      authentication: { type: 'none' },
    });

    const p2 = await store.create({
      name: 'p2',
      git: { name: 'User 2', email: 'u2@test.com' },
      authentication: { type: 'none' },
    });

    await store.setActive(p2.id);
    const active = await store.getActive();
    assert.strictEqual(active?.id, p2.id);

    const updated = await store.update(p1.id, {
      name: 'p1-updated',
      git: { email: 'u1-new@test.com' },
      github: { host: 'github.com', username: 'u1-gh' },
    });
    assert.strictEqual(updated.name, 'p1-updated');
    assert.strictEqual(updated.git.email, 'u1-new@test.com');
    assert.strictEqual(updated.github?.username, 'u1-gh');

    const clearedGh = await store.update(p1.id, {
      github: { username: '' },
    });
    assert.strictEqual(clearedGh.github, undefined);
  });

  it('should manage repository associations', async () => {
    const p1 = await store.create({
      name: 'client-a',
      git: { name: 'Client A', email: 'client@a.com' },
      authentication: { type: 'none' },
    });

    const repoPath = 'C:/Projects/ClientA-Repo';
    await store.setAssociation(repoPath, p1.id);

    const associatedId = await store.getAssociation(repoPath);
    assert.strictEqual(associatedId, p1.id);

    // Deleting profile removes association
    await store.delete(p1.id);
    const afterDeleteAssoc = await store.getAssociation(repoPath);
    assert.strictEqual(afterDeleteAssoc, undefined);
  });

  it('should handle repository associations case-insensitively on Windows and macOS', async () => {
    const p1 = await store.create({
      name: 'client-b',
      git: { name: 'Client B', email: 'client@b.com' },
      authentication: { type: 'none' },
    });

    const repoPath = 'C:/Projects/ClientB-Repo';
    await store.setAssociation(repoPath, p1.id);

    // Exact match
    assert.strictEqual(await store.getAssociation('C:/Projects/ClientB-Repo'), p1.id);
    // Lowercase match
    assert.strictEqual(await store.getAssociation('c:/projects/clientb-repo'), p1.id);
    // Mixed case match
    assert.strictEqual(await store.getAssociation('C:/PROJECTS/clientb-repo'), p1.id);
    // Trailing slash and backslash matches
    assert.strictEqual(await store.getAssociation('C:/Projects/ClientB-Repo/'), p1.id);
    assert.strictEqual(await store.getAssociation('C:\\projects\\clientb-repo\\'), p1.id);

    // Remove using different casing and trailing slash
    await store.removeAssociation('c:/projects/clientb-repo/');
    assert.strictEqual(await store.getAssociation(repoPath), undefined);
  });

  it('should support renaming a profile and reject colliding names', async () => {
    const alpha = await store.create({
      name: 'alpha',
      git: { name: 'Alpha', email: 'alpha@test.com' },
      authentication: { type: 'none' },
    });

    const beta = await store.create({
      name: 'beta',
      git: { name: 'Beta', email: 'beta@test.com' },
      authentication: { type: 'none' },
    });

    // Renaming alpha to beta should fail
    await assert.rejects(
      async () => {
        await store.update(alpha.id, { name: 'beta' });
      },
      /already exists/
    );

    // Renaming alpha to gamma should succeed
    const renamed = await store.update(alpha.id, { name: 'gamma' });
    assert.strictEqual(renamed.name, 'gamma');

    const fetched = await store.get(alpha.id);
    assert.strictEqual(fetched?.name, 'gamma');
  });

  it('should enforce validation on create and update', async () => {
    await assert.rejects(
      () => store.create({ name: '', git: { name: 'A', email: 'a@b.com' }, authentication: { type: 'none' } }),
      /Invalid profile name/
    );
    await assert.rejects(
      () => store.create({ name: 'ok', git: { name: 'A'.repeat(129), email: 'a@b.com' }, authentication: { type: 'none' } }),
      /Invalid git author name/
    );
    await assert.rejects(
      () => store.create({ name: 'ok', git: { name: 'A', email: 'not-an-email' }, authentication: { type: 'none' } }),
      /Invalid git author email/
    );
    await assert.rejects(
      () => store.create({ name: 'ok', git: { name: 'A', email: 'a@b.com' }, folderRules: ['../escape'], authentication: { type: 'none' } }),
      /Invalid folder rule/
    );
    await assert.rejects(
      () => store.create({ name: 'ok', git: { name: 'A', email: 'a@b.com' }, authentication: { type: 'ssh', sshKeyPath: '-oProxyCommand=evil' } }),
      /Invalid SSH key path/
    );
    await assert.rejects(
      () => store.create({ name: 'ok', git: { name: 'A', email: 'a@b.com' }, github: { username: 'u', host: '-bad' }, authentication: { type: 'none' } }),
      /Invalid GitHub host/
    );

    const p = await store.create({ name: 'valid', git: { name: 'A', email: 'a@b.com' }, authentication: { type: 'none' } });
    await assert.rejects(() => store.update('missing-id', { name: 'x' }), /not found/);
    await assert.rejects(() => store.update(p.id, { git: { name: '   ' } }), /Invalid git author name/);
    await assert.rejects(() => store.update(p.id, { git: { email: 'bad' } }), /Invalid git author email/);
    await assert.rejects(() => store.update(p.id, { github: { host: '-bad' } }), /Invalid GitHub host/);
  });

  it('should handle getByName, active fallback on delete, setActive errors, and setMemento', async () => {
    const p1 = await store.create({ name: 'First', git: { name: 'One', email: 'one@test.com' }, authentication: { type: 'none' } });
    const p2 = await store.create({ name: 'Second', git: { name: 'Two', email: 'two@test.com' }, authentication: { type: 'none' } });

    // Creating second profile must not overwrite active first profile
    assert.strictEqual((await store.getActive())?.id, p1.id);
    assert.strictEqual((await store.getByName('FIRST'))?.id, p1.id);

    await assert.rejects(() => store.setActive('non-existent'), /non-existent/);
    await store.setActive(p2.id);
    assert.ok((await store.get(p2.id))?.metadata.lastUsedAt);

    // Deleting non-active profile preserves current active profile
    await store.delete(p1.id);
    assert.strictEqual((await store.getActive())?.id, p2.id);
    assert.strictEqual((await store.list()).length, 1);

    // Deleting non-existent is a no-op
    await store.delete('non-existent');
    assert.strictEqual((await store.list()).length, 1);

    // Deleting remaining active profile leaves store empty
    await store.delete(p2.id);
    assert.strictEqual((await store.list()).length, 0);

    // setMemento resets cache
    store.setMemento(new InMemoryMemento());
    assert.strictEqual((await store.list()).length, 0);
  });
});
