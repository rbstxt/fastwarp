# Releasing FastWarp

## Web

`.github/workflows/build.yml` builds `web/dist` and uploads it as the `web-dist` artifact. There is no deploy
workflow: deployment to Cloudflare Workers (`wrangler.jsonc`) is manual from the repository root.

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

`.github/workflows/` currently has no native release or packaging workflow. Pushing a `v*` tag does not build or
publish the desktop app; `.github/workflows/rust.yml` only runs the crate tests, Clippy, a native `cargo check -p
rw-app` and a wasm32 check.

The workspace version is `[workspace.package] version` in `Cargo.toml`; `web/package.json` carries the Web
package version. Keep them equal when bumping. The 0.1.0 entry in [`CHANGELOG.md`](../CHANGELOG.md) describes the
first release; old workflow details are in git history.
