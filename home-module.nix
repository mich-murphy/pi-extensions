self: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.pi-coding-agent;
  link = "${cfg.configDir}/pi-extensions";
  tested = (lib.importJSON ./package.json).devDependencies."@earendil-works/pi-coding-agent";
  modelIds = lib.attrValues (lib.importJSON ./packages/pi-claude/model-ids.json);
in {
  options.programs.pi-coding-agent.claudeReserveTokens = lib.mkOption {
    type = lib.types.nullOr lib.types.ints.unsigned;
    default = null;
    description = "Tokens Pi keeps free before it compacts a session on any pi-claude model.";
  };

  config = {
    assertions = [
      {
        assertion = cfg.package.version == tested;
        message = "pi-extensions was tested with Pi ${tested}, but this configuration installs ${cfg.package.version}.";
      }
    ];

    home.file.${link}.source = self.packages.${pkgs.stdenv.hostPlatform.system}.pi-extensions;

    programs.pi-coding-agent.settings = {
      packages = [link];
      compaction.modelOverrides = lib.mkIf (cfg.claudeReserveTokens != null) (
        lib.genAttrs (map (id: "claude/${id}") modelIds) (_: {
          reserveTokens = cfg.claudeReserveTokens;
        })
      );
    };
  };
}
