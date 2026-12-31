const { createHash } = require('node:crypto');

/**
 * The part of Perkeep's HTTP API that the Perkeep store needs. See
 * https://github.com/perkeep/perkeep/tree/master/doc/protocol
 */
class PerkeepClient {
  /**
   * @param {string} url address of the Perkeep server, with its path prefix if it has one
   * @param {string} [username] for a Perkeep server with `userpass` authentication
   * @param {string} [password]
   * @param {number} [timeout_ms] how long one request to Perkeep may take
   */
  constructor ({ url, username, password, timeout_ms: timeout }) {
    if (!url) throw new Error('The address (url) of the Perkeep server is missing');
    this._url = url.endsWith('/') ? url : url + '/';
    this._timeout = timeout ?? 30000;
    this._headers = username || password
      ? { Authorization: 'Basic ' + Buffer.from(`${username || ''}:${password || ''}`).toString('base64') }
      : {};
  }

  async _request (url, options = {}) {
    let response;
    try {
      response = await fetch(url, {
        ...options,
        headers: { ...this._headers, ...options.headers },
        redirect: 'error',
        signal: AbortSignal.timeout(this._timeout)
      });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      throw new Error('Perkeep does not answer', { cause: err });
    }
    const message = (await response.text().catch(() => '')).trim().slice(0, 200);
    throw new Error(`Perkeep answered ${response.status} to ${options.method || 'GET'} ${new URL(url).pathname}: ${message}`);
  }

  /** Where the parts of this Perkeep server are, and which key it signs with */
  async _discover () {
    if (!this._discovery) {
      const body = await this._request(this._url, { headers: { Accept: 'text/x-camli-configuration' } });
      const { blobRoot, searchRoot, signing } = JSON.parse(body.toString());
      if (!blobRoot || !searchRoot || !signing?.signHandler) {
        throw new Error('Perkeep must have its index and its signing handler turned on');
      }
      const absolute = path => new URL(path, this._url).href;
      this._discovery = {
        blobs: absolute(blobRoot + 'camli/'),
        describe: absolute(searchRoot + 'camli/search/describe'),
        sign: absolute(signing.signHandler),
        signer: signing.publicKeyBlobRef
      };
    }
    return this._discovery;
  }

  /** @returns {Promise<Buffer>} */
  async getBlob (ref) {
    const { blobs } = await this._discover();
    return this._request(blobs + ref);
  }

  /**
   * @param {string|Buffer} content
   * @returns {Promise<string>} the reference of the blob
   */
  async putBlob (content) {
    const { blobs } = await this._discover();
    const ref = 'sha224-' + createHash('sha224').update(content).digest('hex');
    await this._request(blobs + ref, { method: 'PUT', body: content });
    return ref;
  }

  /** Stores a JSON object as a schema blob. */
  putSchema (fields) {
    return this.putBlob(schemaJson(fields));
  }

  /** Stores a JSON object as a schema blob signed by the owner of the Perkeep server. */
  async putSigned (fields) {
    const { sign, signer } = await this._discover();
    const json = schemaJson({ ...fields, camliSigner: signer });
    return this.putBlob(await this._request(sign, { method: 'POST', body: new URLSearchParams({ json }) }));
  }

  /**
   * @param {string} ref
   * @param {Object[]} [rules] which references to follow from there
   * @returns {Promise<Object>} the described blobs, by reference
   */
  async describe (ref, rules) {
    const { describe } = await this._discover();
    const body = await this._request(describe, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blobrefs: [ref], depth: 1, rules })
    });
    return JSON.parse(body.toString()).meta || {};
  }
}

/** Every schema blob has to start with its version. */
function schemaJson (fields) {
  return '{"camliVersion": 1,\n' + JSON.stringify(fields, null, 2).slice(2);
}

module.exports = PerkeepClient;
