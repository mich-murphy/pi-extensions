# Publish and pin a gateway release

Setup builds or downloads only the gateway pinned in the [catalog](../onboarding/catalog.ts). This page explains how to publish a release and update the pin.

## Publish a release

A published version is immutable. To change the source, binaries, or manifest, increase the version in `Cargo.toml` and use a new tag. Never overwrite or move an existing release.

The [**Stage gateway release**](../../../.github/workflows/gateway-release.yml) workflow builds every target and uploads artifacts that expire after 14 days. It never creates a release.

Before you begin, install Python 3.11 or later, and open a shell at the root of the repository.

1. Run the workflow by hand on the commit that you plan to tag. Don't use the run from a pull request, because it builds a temporary merge commit.
2. Review the staging run: source revision, compiler, binary identity, linkage, and baselines. Check that the consumer jobs pass on every target.
3. Download the `gateway-release-candidate-REVISION` artifact into a directory named `release`. `REVISION` is the full commit ID of the staging run.
4. Verify the archive for each target. Replace `MANIFEST_SHA256` with the manifest SHA-256 that the run printed, and `TARGET` with the target, such as `aarch64-apple-darwin`:

   ```sh
   python3 packages/pi-peers/gateway/release/artifacts.py verify \
     --manifest release/manifest.json --manifest-sha256 MANIFEST_SHA256 \
     --directory release --target TARGET
   ```

5. Get explicit authorization to publish.
6. Create the tag `pi-gateway-vVERSION` at the staged revision. Replace `VERSION` with the version in `Cargo.toml`. Upload the verified manifest and archives without rebuilding them, and publish with `--latest=false`.
7. [Update the pin](#update-the-pin), and then start a new workflow run on the commit that updates the catalog. Check that the step that acquires the gateway from the public release passes on every target. Don't rerun the staging run, because it uses the old catalog.

Until these steps pass, report the download as unavailable. Don't use placeholder hashes.

The macOS binary is ad hoc signed and isn't notarized. Never bypass Gatekeeper or clear the quarantine flag.

## Update the pin

The catalog has one pin for the Nix build and one for the download. In both, set `sourceRevision` to the full ID of the tagged commit and `version` to the released version, and then set the hash for each:

- **`native.manifestSha256`:** use the manifest SHA-256 from the staging run, and check it against the published asset. Never trust the `manifest.sha256` file next to it alone.
- **`nix.narHash`:** extract a trusted local `git archive SOURCE_REVISION` into an empty directory, and run `nix hash path --sri` on that directory. Never take the hash from a downloaded source.

The commit that changes the catalog must descend from the pinned revision.

Record the hash of the Nix binary for each build. Don't expect a rebuild to have the same hash, because the binary embeds the sandbox path.
