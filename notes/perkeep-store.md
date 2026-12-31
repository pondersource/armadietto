# Perkeep store

The monolithic server can keep documents in [Perkeep](https://perkeep.org)
instead of in files. Apps notice no difference: they log in to Armadietto and
speak remoteStorage. Perkeep itself needs no changes, and only Armadietto has to
be able to reach it.

This is an experiment. It was tested with Perkeep's `master` of December 2026.
Older versions do not work: they lack the `multi` claims that this store uses.

## Use

1. Run Perkeep with a password, for example `"auth": "userpass:armadietto:<password>"`
   in its `server-config.json`. Its index and signing handler must be on, which is the default.
2. Add this to the configuration file of Armadietto:

   ```json
   "storage_path": "/var/lib/armadietto",
   "perkeep": {
     "url": "http://127.0.0.1:3179/",
     "username": "armadietto"
   }
   ```

3. Set the environment variable `PERKEEP_PASSWORD`, or add `"password"` to `"perkeep"`.

Use HTTPS if Perkeep runs on another machine. `"timeout_ms"` in `"perkeep"` sets
how long one request to Perkeep may take (30000 by default).

As a library: `new Armadietto.Perkeep({ path: '/var/lib/armadietto', perkeep: { url, username, password } })`

## What is stored where

`storage_path` still holds the accounts, password hashes and access tokens, and
for every user a `perkeep.json` with the reference of their root folder. **Back it
up:** without `perkeep.json` Armadietto does not find the documents, although they
are still in Perkeep. A new account never gets the documents of an earlier one with
the same name.

In Perkeep, every folder and document is a permanode. Folders point to what is in
them with `camliPath:<name>`, and documents to a `file` with `camliContent`, so
Perkeep's own web interface can show them. The attributes
`remoteStorageETag`, `remoteStorageContentType` and `remoteStorageContentLength`
hold the rest. Every write is one signed `multi` claim for the document and all
folders above it, so a crash never leaves half a change.

## Limits

* **Deleted documents are not erased.** Apps no longer see them, but their
  content and every earlier version stay in Perkeep. Don't use this store if you
  must be able to erase data.
* The owner of the Perkeep server can read all documents of all users.
* Only one Armadietto process may use these permanodes, and nothing else may
  change them. A change made in Perkeep directly does not get a new version, so
  apps would miss it.
* Every write adds some small blobs to Perkeep, also when the content is the same.
* A name can have 500 characters at most, and characters other than letters,
  digits and a few signs count three times or more. Names can not contain an encoded slash.
  The app gets status 500 for such a name.
* Documents are held in memory while they are read or written, as in the file system store.

## Tests

The tests need a running Perkeep server, and leave their documents in it, so use an empty one:

```sh
PERKEEP_URL=http://127.0.0.1:3179/ PERKEEP_USERNAME=armadietto PERKEEP_PASSWORD=secret \
  npx mocha --exit --timeout 20000 -u bdd-lazy-var/getter spec/stores/perkeep_spec.js
```
