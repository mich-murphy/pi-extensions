# Publish and pin a gateway release

Setup builds or downloads only the gateway pinned in the [catalog](../onboarding/catalog.ts). The [release helper](../gateway/release/artifacts.py) and setup check the archive format, targets and hashes. The steps below are the ones they can't check.

## Publish a release

A published version is immutable. Any change to source, binaries, or manifest needs a `Cargo.toml` version bump and a new tag. Never overwrite or move an existing `pi-gateway-v<version>` release.

The [**Stage gateway release**](../../../.github/workflows/gateway-release.yml) workflow builds every target and uploads expiring artifacts. It never creates a release.

1. Review the staging run: source revision, compiler, binary identity, linkage, and baselines. Check that the consumer jobs pass on every target.
2. Download `gateway-release-candidate-<revision>` into `release`. With Python 3.11 or later, verify it for each target. Replace `MANIFEST_SHA256` with the manifest SHA-256 that the run printed, and `TARGET` with the target, such as `aarch64-apple-darwin`:

   ```sh
   python3 packages/pi-peers/gateway/release/artifacts.py verify \
     --manifest release/manifest.json --manifest-sha256 MANIFEST_SHA256 \
     --directory release --target TARGET
   ```

3. With explicit authorization, create tag `pi-gateway-v<version>` at that revision. Upload the verified manifest and archives without rebuilding. Publish with `--latest=false`.
4. Pin the published manifest SHA-256 and full revision in the catalog, then check a real download.

Until these steps pass, report the native route as unavailable. Don't ship placeholder hashes.

The macOS binary is ad hoc signed, not notarised. Never bypass Gatekeeper or clear quarantine.

## Change a pin

- Derive the `narHash` from a trusted local `git archive <sourceRevision>` with `nix hash path --sri`. Never take it from a downloaded source.
- Review the manifest SHA-256 against the published asset. Never trust the adjacent `manifest.sha256` alone.
- The catalog commit must descend from the pinned revision.
- Record the Nix binary hash for each build. Rebuilds embed the sandbox path, so hashes differ across builds.
