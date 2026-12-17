# Antigravity worker for ACP Gateway (railyard-neon)

This directory installs ACP Gateway 1.9.0 with an isolated Antigravity CLI worker for public, non-confidential prompts. It registers as the MCP server `railyard-neon`.

The Gateway source stays at upstream commit `9669951151ae9650731e2c1d23e94104056f6e2d` with its bundled npm dependencies unchanged. Nothing here modifies upstream source, the Antigravity client or its configuration, and no package install scripts run.

## How it runs

`serve.mjs` is the MCP stdio adapter. It starts the sibling `launch` script with only `HOME` and a minimal `PATH`. `launch` runs `backend.py`, which starts two processes and relays messages between them.

- **Controller.** The unmodified Gateway runs in an Apple container VM with no network interfaces besides loopback, no DNS and a read-only root. The release, the files in `vm/` and an empty work directory are mounted read-only.
- **Worker.** The signed `agy acp --sandbox` runs under the macOS sandbox profile in `official.sb`, with disposable app data, tools denied and Swarm off. Outbound TLS goes through a local proxy that allows only the Google endpoints listed in `backend.py`.

`backend.py` allows only the expected MCP and ACP methods, requires a read-only session in the empty work directory and stops if the worker reports a tool call. Before each run it rechecks the worker, kernel and container image digests against `pins.json`.

When its input ends, `backend.py` closes the input of both processes and gives them 12 seconds together to exit before stopping them. It exits with status 0 only when both exited on their own with status 0. Any other outcome is a nonzero exit, which the adapter reports as an unverified close.

## Use from Codex

The server has two tools.

- `neon_research` sends one self-contained public prompt to `gemini-4-neon` and waits for the answer. It requires `prompt`, `effort` and `public: true`. Effort is one of `low`, `medium`, `high` or `xhigh`.
- `neon_close` closes a session that was kept open.

Send only content you are allowed to share publicly. Never include credentials, private code, workspace files or conversation context.

By default one call is the whole job. The server opens a session, sends the prompt, returns the answer and closes the session.

```json
{"prompt": "Summarize the main changes in the public Python 3.13 release notes in five bullet points.", "effort": "medium", "public": true}
```

```json
{"model": "gemini-4-neon", "effort": "medium", "answer": "...", "closed": true}
```

For follow-up questions, pass `keepSession: true` on the first call. The result then includes `sessionId`, `closed: false` and `idleExpirySeconds: 45`. Pass that `sessionId` with each follow-up on the same MCP connection. Sessions do not carry over to a new connection or a restarted server, and only one session can be open at a time. Call `neon_close` with the `sessionId` when you are done. If no request arrives within 45 seconds after a response, the server closes the session itself and rejects its ID afterwards.

Every result carries the same fields twice, as `structuredContent` and as JSON text in `content`. Clients that read only one of them get the same data.

Errors set `isError` and report `promptSent` and, once a session exists, `closed`. When `promptSent` is true, do not retry the same prompt automatically, because the model may already have processed it. When an error includes `answer`, use that answer. A busy error means another call is running on the same connection and nothing was sent.

## Requirements

- Apple silicon Mac with [Apple container](https://github.com/apple/container) 1.7.1
- Python 3.11 or newer. Python 3.13 or older also needs the `zstd` command when installing the kernel from its archive.
- Node.js 24
- Antigravity CLI 1.5.31, the build in `pins.json` signed by Google LLC (team `EQHXZ8M8AV`), already signed in through its own login
- Git and a clean checkout of this fork whose history includes commit `9669951151ae9650731e2c1d23e94104056f6e2d`. The installer builds the Gateway from that commit with `git archive`, so run `git fetch --unshallow` first in a shallow clone.

If Homebrew has moved past Antigravity CLI 1.5.31, download Google's signed 1.5.31 archive, extract it and pass the binary with `--agy`. The archive is [cli_mac_arm64.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.31-6688508300099584/darwin-arm/cli_mac_arm64.tar.gz) with SHA-256 `34752db78cee0e846f225385ed9d8d5db021a06c106758638b778fdccdd65d51`. Its `antigravity` member is the pinned binary.

```sh
shasum -a 256 cli_mac_arm64.tar.gz   # must match the digest above
mkdir -p "$HOME/.local/share/antigravity-cli-1.5.31"
tar -xzf cli_mac_arm64.tar.gz -C "$HOME/.local/share/antigravity-cli-1.5.31" antigravity
```

Then pass `--agy "$HOME/.local/share/antigravity-cli-1.5.31/antigravity"` and keep that file in place, because the launcher runs it from the recorded path. Without `--agy`, the installer uses `agy` on `PATH` and follows a Homebrew cask wrapper to the signed binary beside it.

Every input is checked against `pins.json`. A new Antigravity, kernel, image or Gateway build needs a new review and a new pin.

## Install

From the root of the fork checkout:

```sh
container image pull --platform linux/arm64 docker.io/library/node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
python3 integrations/antigravity/install.py --node "$(command -v node)"
```

The installer pulls that image by digest itself if it is missing, and it never uses or changes a tag. Without other options, it downloads the npm package and the kernel archive and verifies both. To use copies you already downloaded:

```sh
python3 integrations/antigravity/install.py --npm-tarball "/path/to/acp-gateway-daemon-1.9.0.tgz" --kernel "/path/to/kata-static-4.3.1-arm64.tar.zst" --node "/path/to/node24" --agy "/path/to/agy"
```

`--kernel` accepts either the pinned `vmlinux` or the kernel archive that Apple container 1.7.1 recommends. That archive is `kata-static-4.3.1-arm64.tar.zst` from the [Kata Containers 4.3.1 release](https://github.com/kata-containers/kata-containers/releases/tag/4.3.1). Check either file with `shasum -a 256` against `kernel.sha256` or `kernel.archive_sha256` in `pins.json`.

The installer builds into a temporary directory inside the prefix and moves it to `versions/<id>` only after every check passes. It then points `current` at the new version. The default prefix is `~/.local/share/railyard-neon`. Use `--prefix "DIR"` for a separate staging install.

```text
~/.local/share/railyard-neon/
  current -> versions/1.9.0-9669951-<fork commit>
  versions/1.9.0-9669951-<fork commit>/
    install.json   source revisions and resolved tool paths
    launch  backend.py  official.sb  pins.json  serve.mjs  vm/  vmlinux  release/
```

`install.json` identifies the Gateway commit and tree, the fork commit that supplied this directory, the install time and the Python, Node, container and Antigravity paths used at runtime. The installer resolves Node and Antigravity to real paths, so a Homebrew or version-manager upgrade that removes them stops the launcher until you reinstall.

## Register

The installer prints the registration command and changes no Codex configuration unless you pass `--register`.

```sh
codex mcp add railyard-neon -- "/path/to/node24" "$HOME/.local/share/railyard-neon/current/serve.mjs"
```

With `--register`, the installer first checks that `railyard-neon` is not registered yet and stops before installing if it is. It runs the command after the new version passes every check and switches `current` only if registration succeeds. To replace an existing registration, run `codex mcp remove railyard-neon` first. The registration points at `current`, so upgrades and rollbacks take effect without registering again.

Restart Codex after adding, changing or removing the registration so it picks up the change.

## Upgrade

Commit the new integration revision in the fork, then run the installer again. Each fork commit installs into its own version directory. If any check fails, `current` and the registration stay as they were. The installer refuses to overwrite a version directory that already exists.

## Roll back

List the installed versions and point `current` at an earlier one.

```sh
cd "$HOME/.local/share/railyard-neon"
ls versions
previous="1.9.0-9669951-0123456789ab"   # replace with a name listed above
ln -sfn "versions/$previous" current
```

Remove old version directories by hand when you no longer need them.

## Uninstall

```sh
codex mcp remove railyard-neon
rm -rf "$HOME/.local/share/railyard-neon"
```

Restart Codex afterwards. Remove the pinned image with `container image delete` if nothing else uses it.

## Tests

The tests run offline with stand-in tools. They do not contact the network, start containers, use provider quota or change Codex configuration.

```sh
python3 -m unittest discover -s integrations/antigravity/test -p '*_test.py'
node --test integrations/antigravity/test/*.test.mjs
```

The Python tests cover the installer and the launcher's exit status when its input ends. The launcher tests replace `official.sb` with a permissive profile so the stand-in worker can start, so they do not test the sandbox itself. The Node tests cover the MCP adapter against a mock Gateway. Run them with Node 24.

## Limitations

- For public prompts only. The worker can reach every loopback port on the host, including unrelated local services, and uses the existing Antigravity sign-in from the login keychain.
- Provider-side retention is outside this integration's control.
- Apple container 1.7.1 on Apple silicon is the only tested controller.
