/* eslint-env mocha, chai, node */
/* eslint-disable no-unused-expressions */
const { mkdtempSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const { itBehavesLike } = require('bdd-lazy-var');
const Perkeep = require('../../lib/stores/perkeep');
require('../store_spec');

const perkeep = {
  url: process.env.PERKEEP_URL,
  username: process.env.PERKEEP_USERNAME,
  password: process.env.PERKEEP_PASSWORD
};

// Not part of `npm test`, because it needs a Perkeep server. See notes/perkeep-store.md
describe('Perkeep store', function () {
  if (!perkeep.url) {
    it('needs PERKEEP_URL');
    return;
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'armadietto-perkeep-'));
  const store = new Perkeep({ path: dir, perkeep });
  after(() => rm(dir, { recursive: true, force: true }));
  itBehavesLike('Stores', store);

  describe('with documents of its own', () => {
    const user = 'perky';
    const put = (name, text, version) => store.put(user, name, 'text/plain', Buffer.from(text), version);
    const read = async name => (await store.get(user, name)).item?.value.toString();
    const list = async name => Object.keys((await store.get(user, name)).item.items);
    before(() => store.createUser({ username: user, email: 'perky@example.com', password: 'locog' }));

    it('has decoded names in listings', async () => {
      const names = ['a?b#c&d=e+f;g,h@i:j.txt', '100% "é" *', '__proto__', '%2F'];
      for (const name of names) await put('/names/' + encodeURIComponent(name), name);
      expect(await list('/names/')).to.have.members(names);
      for (const name of names) expect(await read('/names/' + encodeURIComponent(name))).to.equal(name);
    });

    it('refuses names that Perkeep can not index', async () => {
      await expect(put('/names/' + 'x'.repeat(501), 'x')).to.be.rejectedWith('too long');
      await put('/names/' + 'x'.repeat(500), 'long');
      expect(await read('/names/' + 'x'.repeat(500))).to.equal('long');
      await expect(put('/names/a%2Fb', 'x')).to.be.rejectedWith('can not be stored');
      expect(await read('/names/a%2Fb')).to.be.undefined;
    });

    it('stores an empty document, and one of several chunks', async () => {
      await put('/sizes/empty', '');
      expect(await read('/sizes/empty')).to.equal('');
      const large = Buffer.alloc(2.5 * 1024 * 1024, 'chunk');
      await store.put(user, '/sizes/large', 'x/y', large);
      const { item } = await store.get(user, '/sizes/large');
      expect(item.value.equals(large)).to.be.true;
      expect(item['Content-Length']).to.equal(large.length);
    });

    it('changes the version of every folder above a changed or deleted document, and of no other', async () => {
      const versions = () => Promise.all(['/', '/deep/', '/deep/er/', '/other/'].map(async name => (await store.get(user, name)).item.ETag));
      await put('/other/x', 'x');
      await put('/deep/er/a', 'a');
      await put('/deep/er/b', 'b');
      const before = await versions();
      await put('/deep/er/a', 'a');
      const between = await versions();
      await store.delete(user, '/deep/er/a');
      const after = await versions();
      expect(before.map((version, i) => version !== between[i])).to.deep.equal([true, true, true, false]);
      expect(between.map((version, i) => version !== after[i])).to.deep.equal([true, true, true, false]);
    });

    it('removes folders with their last document, but no others', async () => {
      await put('/empty/one/two/x', 'x');
      await put('/empty/y', 'y');
      await store.delete(user, '/empty/one/two/x');
      expect(await list('/empty/')).to.deep.equal(['y']);
      await store.delete(user, '/empty/y');
      expect(await list('/')).not.to.include('empty/');
      await put('/empty/one/two/x', 'again');
      expect(await read('/empty/one/two/x')).to.equal('again');
      expect(await list('/empty/one/two/')).to.deep.equal(['x']);
    });

    it('keeps all of many simultaneous writes, and lets one conditional write win', async () => {
      await Promise.all(Array.from({ length: 20 }, (_, i) => put('/many/' + i, String(i))));
      expect(await list('/many/')).to.have.length(20);
      const { item } = await store.get(user, '/many/1');
      const results = await Promise.all(['a', 'b', 'c'].map(text => put('/many/1', text, `"${item.ETag}"`)));
      expect(results.map(({ conflict }) => conflict)).to.deep.equal([false, true, true]);
      expect(await read('/many/1')).to.equal('a');
    });

    it('finds everything again after a restart', async () => {
      await put('/restart/x', 'still here');
      const restarted = new Perkeep({ path: dir, perkeep });
      expect((await restarted.get(user, '/restart/x')).item.value.toString()).to.equal('still here');
    });

    it('does not let a document act as a Perkeep claim', async () => {
      await put('/claim/victim', 'safe');
      const root = await store._readRoot(user);
      const nodes = await store._resolve(root, ['claim', 'victim']);
      // the signed claim, as text: what someone gets who has a copy of the Perkeep blobs
      const client = store._client;
      const { sign, signer } = await client._discover();
      const json = '{"camliVersion": 1,\n' + JSON.stringify({
        camliType: 'claim',
        claimType: 'set-attribute',
        claimDate: new Date(Date.now() + 60000).toISOString(),
        permaNode: nodes[1].ref,
        attribute: 'camliPath:victim',
        value: nodes[1].ref,
        camliSigner: signer
      }).slice(1);
      const claim = await client._request(sign, { method: 'POST', body: new URLSearchParams({ json }) });
      for (const text of [claim.toString(), '{' + claim, '{ "camliVersion": 1 }']) {
        await put('/claim/attack', text);
        expect(await read('/claim/victim')).to.equal('safe');
        expect(await read('/claim/attack')).to.equal(text);
      }
    });

    it('fails, and does not look empty, when Perkeep does not answer', async () => {
      const offline = new Perkeep({ path: dir, perkeep: { url: 'http://127.0.0.1:9/' } });
      await expect(offline.get(user, '/')).to.be.rejectedWith('does not answer');
      await expect(offline.put(user, '/x/y', 'text/plain', Buffer.from('x'))).to.be.rejectedWith('does not answer');
    });

    it('does not show one user the documents of another', async () => {
      await store.createUser({ username: 'other', email: 'other@example.com', password: 'locog' });
      expect(await list('/')).not.to.be.empty;
      expect((await store.get('other', '/')).item.items).to.deep.equal({});
    });
  });
});
