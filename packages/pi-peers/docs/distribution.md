# Gateway distribution

Setup builds the pinned Nix package when Nix works. On a supported target without Nix, it downloads the pinned native release. Setup never needs a clone, Cargo, a binary cache, or changes to Nix trust settings.

## Pins

`onboarding/catalog.ts` pins both routes to source revision `b81034c753d6a234c0ef73cb3f197536483c87ec` and version `0.4.3`:

- Nix: `narHash` `sha256-j/K+8Wc+1uwbyU2kDUhYf5YMzNRfn+G55CSrv3thP9I=`.
- Native: [`pi-gateway-v0.4.3`](https://github.com/mich-murphy/pi-extensions/releases/tag/pi-gateway-v0.4.3), manifest SHA-256 `a0fb8ae572d5138a20553c5529c2d194bf94b6ab35ed9a65212d1cc8facd3954`.

Follow these rules when you change a pin:

- Derive the `narHash` from a trusted local `git archive <sourceRevision>` with `nix hash path --sri`. Never take it from a downloaded source.
- Review the manifest SHA-256 against the published asset. Never trust the adjacent `manifest.sha256` alone.
- The catalog commit must descend from the pinned revision.
- Record the Nix binary hash for each build. Rebuilds embed the sandbox path, so hashes differ across builds.

## Release contract

| Item | Contract |
| --- | --- |
| Nix reference | `github:mich-murphy/pi-extensions/<sourceRevision>?narHash=<encodedSRI>#pi-gateway` |
| Version | Read from the gateway `Cargo.toml` |
| Release tag | `pi-gateway-v<version>` |
| Asset origin | `https://github.com/mich-murphy/pi-extensions/releases/download/<releaseTag>/` |
| Manifest | `manifest.json`, schema 2, with every target in `gateway/release/targets.json` once |
| Archive | `pi-gateway-<version>-<Rust target>.tar.gz` |
| Members | `pi-gateway` 0755 and `release.json` 0644, regular files only |

A published version is immutable. Any change to source, binaries, or manifest needs a `Cargo.toml` version bump and a new tag. Never overwrite or move an existing `pi-gateway-v<version>` release.

The downloader checks the manifest digest before it reads artifact claims. Then it checks the tag, the full `sourceRevision` in every record and in `release.json`, the archive, and the binary hash, size, and architecture. It rejects extra members, links, path traversal, special files, and wrong modes.

## Targets

| Target | Staging runner | Baseline |
| --- | --- | --- |
| `aarch64-apple-darwin` | `macos-15` | macOS 15 |
| `aarch64-unknown-linux-gnu` | `ubuntu-24.04-arm` | glibc 2.39 |
| `x86_64-unknown-linux-gnu` | `ubuntu-24.04` | glibc 2.39 |

Linux builds run in a digest-pinned Debian bookworm Rust image, so the binary needs only glibc 2.36. Intel macOS, musl, and older macOS have no catalog entry. The macOS binary is ad hoc signed, not notarised. Never bypass Gatekeeper or clear quarantine.

## Publish a release

The **Stage gateway release** workflow runs on pull requests that change the gateway, the release helpers, the peers sources, or the flake. You can also dispatch it. It only uploads expiring Actions artifacts, including `gateway-release-candidate-<revision>`, and never creates a release.

1. Review the staging run: source revision, compiler, binary identity, linkage, and baselines.
2. Check that the consumer jobs pass on every target.
3. With explicit authorisation, create tag `pi-gateway-v<version>` at that revision. Upload the verified manifest and archives without rebuilding. Publish with `--latest=false`.
4. Pin the published manifest SHA-256 and full revision in `onboarding/catalog.ts`, then check a real download.

Until these steps pass, report the native route as unavailable. Don't ship placeholder hashes.

## Installs

- Each attempt writes to a private directory and publishes it with one exclusive `symlink(2)`. Publication never replaces an existing entry.
- Nix builds with `build --out-link` into a private per-attempt path, which is the GC root. It never touches the default profile.
- Setup and repair pass a new `install-<random>` or `repair-install-<random>` root each time.
- Before each gateway start, the launcher removes unnamed `install-*` and `repair-install-*` folders over an hour old. It removes nothing while `pending.json`, `prepared.json`, `repair.json`, or `reset.json` exists.
- Setup never runs a gateway from `PATH` or a project checkout.

## Verify the release helpers

Python 3.11 or later runs the helpers:

```sh
python3 -m unittest discover -s packages/pi-peers/gateway/release -p 'test_*.py'
nix build --no-write-lock-file --max-jobs 2 --cores 2 .#pi-gateway
python3 packages/pi-peers/gateway/release/artifacts.py assemble \
  --directory release --revision <full-source-revision>
python3 packages/pi-peers/gateway/release/artifacts.py verify \
  --manifest release/manifest.json --manifest-sha256 <trusted-pin> \
  --directory release --target aarch64-apple-darwin
```
