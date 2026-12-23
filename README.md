<p align="center">
  <img src="./scripts/brand/assets/web-icon-192.png" width="80" height="80" alt="" />
</p>

<h1 align="center">TX</h1>

<p align="center">One calm place to run coding agents on your own machines.</p>

TX is based on [T3 Code](https://github.com/pingdotgg/t3code), used under its [MIT license](./LICENSE). It is not made by or connected to T3 Tools. For the official app, see [t3.codes](https://t3.codes).

## Install

- **Mac (Apple silicon):** download the `.dmg` from the [latest release](https://github.com/Ilya-tx/t3code/releases/latest).
- **Linux (x64):** `curl -fsSL https://raw.githubusercontent.com/Ilya-tx/t3code/main/scripts/install.sh | sh`, then run `tx`.

## Switch from T3 Code

You do not have to close T3 Code first. Open a plain terminal window (not one inside T3 Code) and paste this, on a Mac or on Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/Ilya-tx/tx/main/scripts/fork/switch-to-tx.sh | bash
```

It downloads the newest TX and checks it, shows what will happen, and asks once. After your yes it waits for chats that are still working, closes T3 Code, makes a backup and opens TX with the same chats and settings. If TX does not start well, T3 Code comes back by itself. Running it again is safe.

- **Only look:** put `| bash -s check` at the end instead. T3 Code is not touched.
- **Go back:** `bash ~/.t3-switch/switch-to-tx.sh back`. T3 Code returns with the chats and settings from before the switch. What you did in TX since then is kept in `~/.t3-switch`, but T3 Code does not show it.

On Linux it switches the T3 Code background service. It needs Python 3.8 or newer. The backup stays in `~/.t3-switch`; delete that folder once you are sure you will not go back.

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
