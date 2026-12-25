{
  description = "pi-extensions development environment";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  inputs.rust-overlay = {
    url = "github:oxalica/rust-overlay/cd348bd66904e06aa4b086710f02488146d47b65";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = {
    self,
    nixpkgs,
    rust-overlay,
    ...
  }: let
    systems = ["aarch64-darwin" "aarch64-linux" "x86_64-linux"];
    forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    rustVersion = "1.100.1";
    gatewayMetadata = builtins.fromTOML (builtins.readFile ./packages/pi-peers/gateway/Cargo.toml);
    toolchainFor = pkgs: (pkgs.extend (import rust-overlay)).rust-bin.stable.${rustVersion}.minimal;
    gatewayChannel = (builtins.fromTOML (builtins.readFile ./packages/pi-peers/gateway/rust-toolchain.toml)).toolchain.channel;
  in {
    homeModules.default = import ./home-module.nix self;

    packages = forAllSystems (pkgs: let
      rustPlatform = pkgs.makeRustPlatform {
        cargo = toolchainFor pkgs;
        rustc = toolchainFor pkgs;
      };
      gateway = assert pkgs.lib.assertMsg (rustVersion == gatewayChannel)
      "gateway Rust toolchain must match the pinned flake toolchain";
        rustPlatform.buildRustPackage {
          pname = gatewayMetadata.package.name;
          version = gatewayMetadata.package.version;
          src = pkgs.lib.cleanSourceWith {
            src = ./packages/pi-peers/gateway;
            filter = path: type: !(builtins.elem (baseNameOf path) ["target" "release"]);
          };
          cargoLock.lockFile = ./packages/pi-peers/gateway/Cargo.lock;
          cargoBuildFlags = ["--bin" "pi-gateway"];
          doCheck = false;
          meta.mainProgram = "pi-gateway";
        };
    in {
      pi-gateway = gateway;
      pi-extensions = pkgs.buildNpmPackage {
        pname = "pi-extensions";
        version = self.shortRev or self.dirtyShortRev or "dirty";
        src = self;
        npmDeps = pkgs.importNpmLock {npmRoot = self;};
        inherit (pkgs.importNpmLock) npmConfigHook;
        npmFlags = ["--omit=dev" "--ignore-scripts" "--legacy-peer-deps"];
        dontNpmBuild = true;
        installPhase = "cp -R . $out";
      };
      default = gateway;
    });

    apps = forAllSystems (pkgs: let
      package = self.packages.${pkgs.stdenv.hostPlatform.system}.pi-gateway;
    in {
      pi-gateway = {
        type = "app";
        program = "${package}/bin/pi-gateway";
      };
      default = self.apps.${pkgs.stdenv.hostPlatform.system}.pi-gateway;
    });

    devShells = forAllSystems (pkgs: let
      rustToolchain = (pkgs.extend (import rust-overlay)).rust-bin.stable.${rustVersion}.minimal.override {
        extensions = ["clippy" "rustfmt"];
      };
    in {
      default = assert pkgs.lib.assertMsg (rustVersion == gatewayChannel)
      "flake.nix rustVersion (${rustVersion}) must equal channel in packages/pi-peers/gateway/rust-toolchain.toml (${gatewayChannel})";
        pkgs.mkShell {
          packages = [
            pkgs.nodejs_26
            rustToolchain
            pkgs.git
            pkgs.prek
            pkgs.jdk
            pkgs.tlaplus
          ];
          CARGO_BUILD_JOBS = "2";
          RUST_TEST_THREADS = "2";
        };
    });

    formatter = forAllSystems (pkgs: pkgs.alejandra);
  };
}
