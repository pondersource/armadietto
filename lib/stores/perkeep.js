const { randomBytes } = require('node:crypto');
const { readFile, writeFile, rename } = require('node:fs/promises');
const FileTree = require('./file_tree');
const PerkeepClient = require('./perkeep_client');
const { getLogger } = require('../logger');

const CHUNK_SIZE = 1024 * 1024;
const BRACE = '{'.charCodeAt(0);
// Perkeep's index refuses keys over 767 bytes. They hold the URL-encoded name and about 220 bytes more.
const MAX_ENCODED_NAME_LENGTH = 500;
const INDEX_TIMEOUT_MS = 10000;

const CHILD = 'camliPath:'; // attributes with this prefix are what Perkeep itself uses for folders
const CONTENT = 'camliContent';
const ETAG = 'remoteStorageETag';
const TYPE = 'remoteStorageContentType';
const LENGTH = 'remoteStorageContentLength';

/**
 * Keeps documents in a Perkeep server. Accounts, password hashes and access
 * tokens stay on the local disk, as in FileTree, because Perkeep never forgets
 * anything and its owner can read everything.
 *
 * Every folder and document is a permanode. All changes that belong to one
 * request are in one signed claim, so they become visible together or not at all.
 * Only one Armadietto process may write to these permanodes.
 */
class Perkeep extends FileTree {
  /**
   * @param {Object} options
   * @param {string} options.path local directory for the accounts
   * @param {Object} options.perkeep see PerkeepClient
   */
  constructor (options) {
    super(options);
    this._client = new PerkeepClient(options.perkeep);
    this._writes = new Map();
  }

  /** Runs the writes of one user one after another. */
  async _exclusive (username, write) {
    const previous = this._writes.get(username);
    const current = (async () => {
      await previous?.catch(() => {});
      return write();
    })();
    this._writes.set(username, current);
    try {
      return await current;
    } finally {
      if (this._writes.get(username) === current) this._writes.delete(username);
    }
  }

  _rootPath (username) {
    return this._resolvePath(username, 'perkeep.json');
  }

  /** @returns {Promise<string|null>} the permanode of the user's root folder */
  async _readRoot (username) {
    try {
      return JSON.parse(await readFile(this._rootPath(username))).root;
    } catch (err) {
      // Any other problem must not look like an empty storage.
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async _createRoot (username) {
    const root = await this._createPermanode();
    const path = this._rootPath(username);
    await writeFile(path + '.new', JSON.stringify({ root }));
    await rename(path + '.new', path);
    return root;
  }

  _createPermanode () {
    return this._client.putSigned({ camliType: 'permanode', random: randomBytes(20).toString('base64') });
  }

  /**
   * Looks up a path with one request, so the result is one consistent state.
   * @returns {Promise<Object[]>} the nodes from the root to the item; shorter if the item does not exist
   */
  async _resolve (root, names, withChildren = false) {
    let rules = withChildren ? [{ attrs: [CHILD + '*'] }] : undefined;
    for (const name of names.toReversed()) {
      rules = [{ attrs: [CHILD + name], ...(rules && { rules }) }];
    }
    if (rules) rules[0].ifResultRoot = true;
    const meta = await this._client.describe(root, rules);

    const nodes = [toNode(meta, root)];
    if (!nodes[0]) throw new Error(`Perkeep does not know the root folder ${root}`);
    for (const name of names) {
      const node = toNode(meta, nodes.at(-1).children.get(name));
      if (!node) break;
      nodes.push(node);
    }
    if (withChildren && nodes.length > names.length) {
      nodes.at(-1).items = Array.from(nodes.at(-1).children, ([name, ref]) => [name, toNode(meta, ref)]);
    }
    return nodes;
  }

  async get (username, pathname, versions, head = false) {
    const isFolder = pathname.endsWith('/');
    const missing = { item: isFolder ? { items: {} } : null };
    const names = parsePath(pathname);
    const root = names && await this._readRoot(username);
    if (!root) return missing;

    const nodes = await this._resolve(root, names, isFolder);
    const node = nodes.length > names.length ? nodes.at(-1) : null;
    if (!node?.etag || node.isDocument === isFolder) return missing;

    const versionMatch = Boolean(this._versionMatch(versions && versions.split(','), node.etag));
    if (isFolder) {
      const items = Object.create(null); // a document can be named __proto__
      for (const [name, child] of node.items) {
        if (!child) throw new Error(`Perkeep did not describe ${name}`);
        items[name + (child.isDocument ? '' : '/')] = child.isDocument ? documentMetadata(child) : { ETag: child.etag };
      }
      return { item: { ETag: node.etag, items }, versionMatch };
    }
    const item = documentMetadata(node);
    if (!versionMatch) item.value = head ? '' : await this._readContent(node);
    return { item, versionMatch };
  }

  async put (username, pathname, type, value, version) {
    const names = parsePath(pathname);
    if (!names?.length) throw new Error('This name can not be stored in Perkeep');
    if (names.some(name => encodeURIComponent(name).length > MAX_ENCODED_NAME_LENGTH)) {
      throw new Error('This name is too long for Perkeep');
    }

    return this._exclusive(username, async () => {
      const root = await this._readRoot(username) || await this._createRoot(username);
      const nodes = await this._resolve(root, names);
      const existing = nodes.length > names.length ? nodes.at(-1) : null;
      const document = existing?.isDocument ? existing : null;

      if (version && (version === '*' ? document : stripQuotes(version) !== document?.etag)) {
        return { conflict: true, created: false };
      }
      const isBelowDocument = nodes.slice(0, names.length).some(node => node.isDocument);
      if (isBelowDocument || (existing && !document)) {
        return { isDir: true, created: false };
      }

      const contentRef = await this._writeContent(names.at(-1), value);
      const modified = nextVersion(nodes[0]);
      const claims = [];
      let parent = root;
      if (!nodes[0].etag) claims.push(set(root, 'title', `remoteStorage of ${username}`));
      claims.push(set(root, ETAG, modified));
      for (const [i, name] of names.entries()) {
        let ref = nodes[i + 1]?.ref;
        if (!ref) {
          ref = await this._createPermanode();
          claims.push(set(ref, 'title', name), set(parent, CHILD + name, ref));
        }
        claims.push(set(ref, ETAG, modified));
        parent = ref;
      }
      claims.push(
        set(parent, CONTENT, contentRef),
        type ? set(parent, TYPE, type) : remove(parent, TYPE),
        set(parent, LENGTH, String(value.length))
      );
      await this._commit(root, modified, claims);
      return { created: !document, modified, conflict: false };
    });
  }

  async delete (username, pathname, version) {
    const names = parsePath(pathname);

    return this._exclusive(username, async () => {
      const root = names?.length && await this._readRoot(username);
      const nodes = root ? await this._resolve(root, names) : [];
      const document = nodes.length > names?.length && nodes.at(-1).isDocument ? nodes.at(-1) : null;
      if (!document) return { deleted: false, conflict: version };
      if (version && stripQuotes(version) !== document.etag) return { deleted: false, conflict: true };

      // Folders that would become empty disappear, too.
      let last = names.length - 1;
      while (last > 0 && nodes[last].children.size === 1) --last;

      const modified = nextVersion(nodes[0]);
      const claims = nodes.slice(0, last + 1).map(node => set(node.ref, ETAG, modified));
      claims.push(remove(nodes[last].ref, CHILD + names[last]));
      await this._commit(root, modified, claims);

      // The document is gone now. This only hides what is left of it in Perkeep's own search.
      for (const { ref } of nodes.slice(last + 1)) {
        try {
          await this._client.putSigned({ camliType: 'claim', claimType: 'delete', claimDate: toDate(modified), target: ref });
        } catch (err) {
          getLogger().warning(`Could not mark ${ref} as deleted in Perkeep: ${err.message}`);
        }
      }
      return { deleted: true, modified: document.etag };
    });
  }

  /** Applies all changes at once and waits until Perkeep's index has them. */
  async _commit (root, version, claims) {
    await this._client.putSigned({ camliType: 'claim', claimType: 'multi', claimDate: toDate(version), claims });
    const deadline = Date.now() + INDEX_TIMEOUT_MS;
    for (;;) {
      const node = toNode(await this._client.describe(root), root);
      if (node?.etag === version) return;
      if (Date.now() > deadline) throw new Error('Perkeep stored a change but did not index it');
      await this._delay(50);
    }
  }

  async _writeContent (fileName, value) {
    const parts = [];
    for (const chunk of split(value)) {
      parts.push({ blobRef: await this._client.putBlob(chunk), size: chunk.length });
    }
    return this._client.putSchema({ camliType: 'file', fileName, parts });
  }

  async _readContent (node) {
    const { parts } = JSON.parse((await this._client.getBlob(node.contentRef)).toString());
    const chunks = [];
    for (const { blobRef } of parts || []) {
      // Other Perkeep programs also write nested parts, but no program should change these permanodes.
      if (!blobRef) throw new Error(`${node.contentRef} was not written by Armadietto`);
      chunks.push(await this._client.getBlob(blobRef));
    }
    const value = Buffer.concat(chunks);
    if (value.length !== node.length) throw new Error(`${node.contentRef} has ${value.length} bytes instead of ${node.length}`);
    return value;
  }
}

/** @returns {string[]|null} the decoded names in a path, or null if Perkeep can't store it */
function parsePath (pathname) {
  try {
    const names = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    return names.some(name => /[/\0]/.test(name)) ? null : names;
  } catch {
    return null;
  }
}

/**
 * Cuts a document in chunks. Perkeep looks for JSON objects with a camliVersion
 * in every blob, so a chunk that could be one is cut once more after its opening
 * braces: a document must not act as a claim.
 */
function * split (value) {
  for (let start = 0; start < value.length; start += CHUNK_SIZE) {
    const chunk = value.subarray(start, start + CHUNK_SIZE);
    const braces = chunk[0] === BRACE && chunk.includes('camliVersion') ? chunk.findIndex(byte => byte !== BRACE) : 0;
    if (braces > 0) yield chunk.subarray(0, braces);
    yield chunk.subarray(braces);
  }
}

function toNode (meta, ref) {
  const attributes = ref && meta[ref]?.permanode?.attr;
  if (!attributes) return null;
  const first = name => attributes[name]?.[0];
  return {
    ref,
    etag: first(ETAG),
    isDocument: Boolean(first(CONTENT)),
    contentRef: first(CONTENT),
    type: first(TYPE) || '',
    length: Number(first(LENGTH)),
    children: new Map(Object.keys(attributes).filter(name => name.startsWith(CHILD) && first(name))
      .map(name => [name.slice(CHILD.length), first(name)]))
  };
}

function documentMetadata (node) {
  return { ETag: node.etag, 'Content-Type': node.type, 'Content-Length': node.length };
}

/** The root has the newest version of all. Claims with the same date have no fixed order. */
function nextVersion (root) {
  return String(Math.max(Date.now(), Number(root.etag || 0) + 1));
}

function toDate (version) {
  return new Date(Number(version)).toISOString();
}

function stripQuotes (version) {
  return version.trim().replace(/"/g, '');
}

function set (permaNode, attribute, value) {
  return { claimType: 'set-attribute', permaNode, attribute, value };
}

function remove (permaNode, attribute) {
  return { claimType: 'del-attribute', permaNode, attribute };
}

module.exports = Perkeep;
