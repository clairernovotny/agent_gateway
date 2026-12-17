# Antigravity MCP server

This directory installs the MCP server `antigravity`. It gives Codex access to the models of the Google Antigravity CLI for public, non-confidential prompts. The server runs ACP Gateway 1.9.0 in an isolated container and the signed Antigravity CLI in a macOS sandbox.

The Gateway source stays at upstream commit `9669951151ae9650731e2c1d23e94104056f6e2d` with its bundled npm dependencies unchanged. Nothing here modifies upstream source, the Antigravity client or its configuration, and no package install scripts run.

## How it runs

`serve.mjs` is the MCP stdio adapter. On the first request that needs the provider, it starts the sibling `launch` script with only `HOME` and a minimal `PATH`. `launch` runs `backend.py`, which starts two processes and relays messages between them over one ACP connection.

- **Controller.** The unmodified Gateway runs in an Apple container VM with no network interfaces besides loopback, no DNS and a read-only root. The release, the files in `vm/` and an empty work directory are mounted read-only.
- **Worker.** The signed `agy acp --sandbox` runs under the macOS sandbox profile in `official.sb`, with disposable app data, tools denied and Swarm off. Outbound TLS goes through a local proxy that allows only the Google endpoints listed in `backend.py`.

One launcher, one container and one worker serve every session of an MCP connection. To keep the Gateway's connection to the worker open between requests, the adapter holds one read-only session that is never prompted. It stops the launcher 45 seconds after the last session closes, or when Codex closes the connection.

`backend.py` allows only the expected MCP and ACP methods and read-only sessions in the empty work directory. It stops if the worker reports a tool call. For each open session it records the `model` and `thought_level` choices the worker advertised for that session, and forwards a settings change only when it names one of them. Mode and other settings stay unchanged. Prompts must name an open session, and worker updates for a session that is not open are dropped. Before starting, it rechecks the worker, kernel and container image digests against `pins.json`.

When its input ends, `backend.py` closes the input of both processes and gives them 9 seconds together to exit before stopping them. The controller reports the Gateway's own exit status and stops the Gateway with a failure status if it is still running after 5 seconds. If the container CLI failed or was stopped, `backend.py` deletes its own named container and confirms that it is gone. It exits with status 0 only when both processes exited on their own with status 0. All of this fits within the adapter's 20-second shutdown limit.

## Use from Codex

The server has three tools.

- `list_models` returns `defaultModel`, every model the provider offers as `models: [{id, name}]`, and the selected `model` with its current `effort` and available `efforts`. Pass `model` to see the efforts of a different model. It sends no prompt.
- `research` sends one self-contained public prompt and waits for the answer. It requires `prompt`, `model` and `public: true`, plus `effort` when that model offers efforts. Use IDs and efforts returned by `list_models`.
- `close_session` closes a session that was kept open.

Send only content you are allowed to share publicly. Never include credentials, private code, workspace files or conversation context.

By default one `research` call is the whole job. The server opens a session, applies the model and effort, sends the prompt, returns the answer and closes that session.

```json
{"prompt": "Summarize the main changes in the public Python 3.13 release notes in five bullet points.", "model": "gemini-4-neon", "effort": "medium", "public": true}
```

```json
{"model": "gemini-4-neon", "effort": "medium", "answer": "...", "closed": true}
```

`closed: true` means the Gateway acknowledged closing exactly that session. Closing one session never affects other sessions or stops the container.

For follow-up questions, pass `keepSession: true` on the first call. The result then includes `sessionId` and `closed: false`. Pass that `sessionId` with each follow-up on the same MCP connection. Each follow-up names its model and effort again. They can differ from the previous call, because the server applies and checks the session's settings before every prompt. Sessions do not carry over to a new connection or a restarted server. Call `close_session` with the `sessionId` when you are done. If no request arrives within 45 seconds after a response, the server closes the session itself and rejects its ID afterwards.

Requests can run at the same time. Each one uses its own session with its own model and effort, and a session handles one request at a time. The adapter adds no limit of its own and guarantees no capacity. ACP Gateway 1.9.0 allows at most 64 live or pending sessions per root, and the adapter's read-only session counts as one of them. Provider quota and the Mac's resources can limit concurrency further.

The server never substitutes a model or effort. If the requested model or effort is not offered for the session, the request fails before anything is sent. Every result carries the same fields twice, as `structuredContent` and as JSON text in `content`.

Errors set `isError` and report `promptSent` and, once a session exists, `closed`. A missing or incomplete answer is always reported as an error. When `promptSent` is true, do not retry the same prompt automatically, because the model may already have processed it. When an error includes `answer`, use that answer.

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

The installer builds into a temporary directory inside the prefix and moves it to `versions/<id>` only after every check passes. It then points `current` at the new version. The default prefix is `~/.local/share/antigravity-mcp`. Use `--prefix "DIR"` for a separate staging install.

```text
~/.local/share/antigravity-mcp/
  current -> versions/1.9.0-9669951-<fork commit>
  versions/1.9.0-9669951-<fork commit>/
    install.json   source revisions and resolved tool paths
    launch  backend.py  official.sb  pins.json  serve.mjs  vm/  vmlinux  release/
```

`install.json` identifies the Gateway commit and tree, the fork commit that supplied this directory, the install time and the Python, Node, container and Antigravity paths used at runtime. The installer resolves Node and Antigravity to real paths, so a Homebrew or version-manager upgrade that removes them stops the launcher until you reinstall.

## Register

The installer prints the registration command and changes no Codex configuration unless you pass `--register`.

```sh
codex mcp add antigravity -- "/path/to/node24" "$HOME/.local/share/antigravity-mcp/current/serve.mjs"
```

With `--register`, the installer reads the Codex MCP server list before changing anything and stops if it cannot read it. It then checks the existing `antigravity` registration. If it already runs this command, the installer leaves it as it is. If it runs anything else, the installer stops without changing it, and you replace it as described in [Recover from a moved Node or Antigravity](#recover-from-a-moved-node-or-antigravity). Otherwise it registers the server after the new version passes every check and switches `current` only if registration succeeds. It never changes other server names. The registration points at `current`, so upgrades and rollbacks take effect without registering again.

Restart Codex after adding, changing or removing the registration so it picks up the change.

## Verify

Check the registration, then list the tools without starting the provider.

```sh
codex mcp get antigravity
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | "/path/to/node24" "$HOME/.local/share/antigravity-mcp/current/serve.mjs"
```

The reply should list `list_models`, `research` and `close_session`. Then call `list_models` from Codex to confirm that the container and the signed-in worker start and report the provider's models.

## Move from railyard-neon

Earlier versions installed the same integration as `railyard-neon` under `~/.local/share/railyard-neon`. The installer leaves that registration and directory in place and prints a reminder when `--register` finds it. Once `antigravity` works, remove the old ones.

```sh
codex mcp remove railyard-neon
rm -rf "$HOME/.local/share/railyard-neon"
```

## Recover from a moved Node or Antigravity

The installer records real paths, and the registration stores the Node path itself. After Node or Antigravity moves, Codex cannot start the server until both are updated. The installer will not rebuild a version directory that already exists. When the fork checkout is still at the commit of an installed version, move that one version aside first. Run these commands from the root of the fork checkout.

```sh
prefix="$HOME/.local/share/antigravity-mcp"
ls -l "$prefix/current"
ls "$prefix/versions"
version="1.9.0-9669951-0123456789ab"   # replace with the version to rebuild, from the listing above
if [ -n "$version" ] && [ -d "$prefix/versions/$version" ] && [ ! -e "$prefix/versions/$version.backup" ]; then
  mv -n "$prefix/versions/$version" "$prefix/versions/$version.backup" &&
  codex mcp remove antigravity &&
  python3 integrations/antigravity/install.py --node "/path/to/node24" --agy "/path/to/agy" --register
else
  echo "Version not found or backup already exists. Nothing was changed."
fi
```

Restart Codex after the install succeeds. Other versions are left untouched. Delete the backup directory by hand once the server works again.

If the install fails, move the backup back with `mv -n "$prefix/versions/$version.backup" "$prefix/versions/$version"`. The server then stays unregistered until an install with `--register` succeeds.

## Upgrade

Commit the new integration revision in the fork, then run the installer again. Each fork commit installs into its own version directory. If any check fails, `current` and the registration stay as they were. The installer refuses to overwrite a version directory that already exists.

## Roll back

List the installed versions and point `current` at an earlier one.

```sh
cd "$HOME/.local/share/antigravity-mcp"
ls versions
previous="1.9.0-9669951-0123456789ab"   # replace with a name listed above
[ -n "$previous" ] && [ -d "versions/$previous" ] && ln -sfn "versions/$previous" current
```

Remove old version directories by hand when you no longer need them.

## Uninstall

```sh
codex mcp remove antigravity
rm -rf "$HOME/.local/share/antigravity-mcp"
```

Restart Codex afterwards. Remove the pinned image with `container image delete` if nothing else uses it.

## Tests

The tests run offline with stand-in tools. They do not contact the network, start containers, use provider quota or change Codex configuration.

```sh
python3 -m unittest discover -s integrations/antigravity/test -p '*_test.py'
node --test integrations/antigravity/test/*.test.mjs
```

The Python tests cover the installer, the launcher's exit status and the backend's settings checks across several sessions. The launcher and backend tests replace `official.sb` with a permissive profile so the stand-in worker can start, so they do not test the sandbox itself. The Node tests cover the MCP adapter against a mock Gateway. Run them with Node 24.

## Limitations

- For public prompts only. The worker can reach every loopback port on the host, including unrelated local services, and uses the existing Antigravity sign-in from the login keychain.
- Provider-side retention is outside this integration's control.
- Apple container 1.7.1 on Apple silicon is the only tested controller.
