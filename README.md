<p align="center">
  <img src="./scripts/brand/assets/web-icon-192.png" width="80" height="80" alt="" />
</p>

<h1 align="center">TX</h1>

<p align="center">One calm place to run coding agents on your own machines.</p>

TX is based on [T3 Code](https://github.com/pingdotgg/t3code), used under its [MIT license](./LICENSE). It is not made by or connected to T3 Tools. For the official app, see [t3.codes](https://t3.codes).

## Install

- **Mac (Apple silicon):** download the `.dmg` from the [latest release](https://github.com/Ilya-tx/t3code/releases/latest).
- **Linux (x64):** `curl -fsSL https://raw.githubusercontent.com/Ilya-tx/t3code/main/scripts/install.sh | sh`, then run `tx`.

## Update

The app offers new TX releases by itself: press its update button. On a server, run `tx update`.

Official T3 Code changes come in through the **Fork Sync** job. It merges and tests them on a side branch and opens a pull request when they are ready, or an issue that says why they are not. Merging the pull request builds the next release.

To do the same by hand:

```sh
scripts/fork/sync-upstream.sh
```

## Releases

Versions are the year, the month and a count: `26.12.1` is the first release of December 2026. The official version a release is built on is in [`upstreamVersion.ts`](./packages/shared/src/upstreamVersion.ts).

## The code

The source keeps the T3 Code name so official changes merge cleanly; the build puts the TX name in. See [`scripts/brand`](./scripts/brand/README.md). The official documentation in [`docs`](./docs/README.md) applies to TX too.
