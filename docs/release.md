# Releasing FastWarp

## Web

Every push to `main` is published to <https://fastwarp.org/>: `.github/workflows/build.yml` builds `web/dist`, uploads
it as the `web-dist` artifact and, when all of its tests have passed, its `deploy` job runs `deploy/release.sh`. The job
uses the `CLOUDFLARE_API_TOKEN` secret of the `production` environment, which only `main` can read.

`https://fastwarp.org/release.json` names the run and the commit that are live. To go back to an earlier build, re-run
the `deploy` job of its run. To publish by hand from the repository root:

```sh
gh run download <the run being released> --name web-dist --dir /tmp/new
gh run download <the run that is live> --name web-dist --dir /tmp/live
deploy/release.sh /tmp/new /tmp/live
```

The script publishes twice: first the new files next to the live page, then, once they have arrived, the new page.
A single `wrangler deploy` serves the new page while some of its files are still missing for a few seconds.

`wrangler.jsonc` publishes `web/dist` for `fastwarp.org`. The earlier host names redirect to it through
the Worker in [`deploy/old-domains/`](../deploy/old-domains/_worker.js):

- `fastwarp.1zworks.com`, `rustwarp.1zworks.com` and `bloodwarp.1zworks.com` answer with a 301 to the same path on
  `https://fastwarp.org/`; BloodWarp's `/?id=<project>` and `/?project=<project>` become `/<project>`.
- Scripts and other files on `fastwarp.1zworks.com` are passed on, for tabs opened before the move.
- `/sw.js` on the old hosts returns a worker that unregisters itself and clears `rustwarp-*` caches.

Deploy that Worker from `deploy/old-domains/` with `wrangler deploy`; its tests are in `test.mjs` and run in
`build.yml`.

## Native desktop

The legacy V8-based desktop app has been removed. FastWarp Native lives in `crates/rw-native-engine`.

The workspace version is `[workspace.package] version` in `Cargo.toml`; `web/package.json` carries the Web
package version. Keep them equal when bumping. The 0.1.0 entry in [`CHANGELOG.md`](../CHANGELOG.md) describes the
first release; old workflow details are in git history.
