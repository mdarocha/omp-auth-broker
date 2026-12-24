{ self }:
{
  config,
  lib,
  pkgs,
  utils,
  ...
}:
let
  cfg = config.services.omp-auth-broker;
  inherit (lib)
    mkEnableOption
    mkIf
    mkOption
    types
    ;
  noAuthenticationWarning = "The broker authenticates no one itself; expose it only through trusted network controls such as Tailscale Serve.";
  settingsFormat = pkgs.formats.json { };
  usesLan = cfg.settings.usageApi != null;
  loginPattern = "[^[:space:]@:*]+@[^[:space:]@*]+|[*]@[^[:space:]@*]+";
  undefinedGroups = lib.optionals (cfg.settings.acl != null) (
    lib.filter (selector: lib.hasPrefix "group:" selector && !(cfg.settings.acl.groups ? ${selector})) (
      lib.concatMap (grant: grant.src) cfg.settings.acl.grants
    )
  );

  limitType = types.submodule {
    options = {
      window = mkOption {
        type = types.strMatching "[1-9][0-9]*[mhd]";
        example = "1d";
        description = "Sliding window the limit applies to, at most 30 days: a number followed by m, h or d.";
      };

      tokens = mkOption {
        type = types.nullOr types.ints.unsigned;
        default = null;
        description = "Input, output and cache tokens allowed per window.";
      };

      requests = mkOption {
        type = types.nullOr types.ints.unsigned;
        default = null;
        description = "Model requests allowed per window.";
      };

      costUsd = mkOption {
        type = types.nullOr types.numbers.nonnegative;
        default = null;
        description = "Cost in US dollars allowed per window, as estimated by omp.";
      };
    };
  };

  grantType = types.submodule {
    options = {
      src = mkOption {
        type = types.nonEmptyListOf (
          types.strMatching "[*]|local|autogroup:tagged|(group|tag):.+|${loginPattern}"
        );
        example = [
          "group:family"
          "tag:ci"
        ];
        description = "Who gets access: a Tailscale login, *@domain, group:name, tag:name, autogroup:tagged, local (processes on this host) or *.";
      };

      dst = mkOption {
        type = types.nonEmptyListOf (types.strMatching "broker:admin|(provider|mcp):.+");
        example = [
          "provider:anthropic"
          "mcp:https://mcp.linear.app/*"
        ];
        description = "What they may use: provider:id, mcp:server-url (both accept a trailing *) or broker:admin.";
      };

      limits = mkOption {
        type = types.listOf limitType;
        default = [ ];
        description = "Limits of each caller on the providers of this grant. Nodes with the same tags share one budget.";
      };
    };
  };

  aclType = types.submodule {
    options = {
      groups = mkOption {
        type = types.attrsOf (types.listOf (types.strMatching loginPattern));
        default = { };
        example = {
          "group:family" = [ "alice@example.com" ];
        };
        description = "Named lists of Tailscale logins. Names start with group:.";
      };

      grants = mkOption {
        type = types.listOf grantType;
        default = [ ];
        description = "Access rules. Everything that no grant allows is denied.";
      };
    };
  };
  stateDirName = lib.removePrefix "/var/lib/" cfg.dataDir;
in
{
  options.services.omp-auth-broker = {
    enable = mkEnableOption "the OMP authentication broker. ${noAuthenticationWarning}";

    package = mkOption {
      type = types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      description = "Package providing the omp-auth-broker executable. ${noAuthenticationWarning}";
    };

    settings = mkOption {
      type = types.submodule {
        freeformType = settingsFormat.type;
        options = {
          port = mkOption {
            type = types.port;
            default = 8765;
            description = "TCP port the broker listens on, bound to loopback only. ${noAuthenticationWarning}";
          };

          hostname = mkOption {
            type = types.nullOr types.str;
            default = null;
            description = "External name allowed in the Host header for DNS-rebinding protection; this is NOT authentication. ${noAuthenticationWarning}";
          };

          logJson = mkOption {
            type = types.bool;
            default = false;
            description = "Emit single-line JSON logs instead of colorized, source-tagged console output.";
          };

          mcpOAuth = mkOption {
            type = types.enum [
              "broker"
              "client"
            ];
            default = "broker";
            description = "Where omp's MCP OAuth logins are kept: in the shared vault, or in each client's own agent.db.";
          };

          acl = mkOption {
            type = types.nullOr aclType;
            default = null;
            description = "Per-caller access, in the style of Tailscale grants. Callers are identified by Tailscale Serve and tailscaled. Without it, everyone who can reach the broker has full access.";
          };

          usageApi = mkOption {
            type = types.nullOr (
              types.submodule {
                options = {
                  address = mkOption {
                    type = types.str;
                    example = "192.168.1.1";
                    description = "Private IP address of this host to serve on. Wildcard and public addresses are refused.";
                  };

                  port = mkOption {
                    type = types.port;
                    default = 8766;
                    description = "TCP port of the usage API. The module does not open it in the firewall.";
                  };
                };
              }
            );
            default = null;
            description = "Serve GET /usage, a read-only quota summary without credentials or account names, on a LAN address. Anyone who can reach the address can read it.";
          };
        };
      };
      default = { };
      description = "Broker settings rendered to JSON. ${noAuthenticationWarning}";
    };

    dataDir = mkOption {
      type = types.path;
      default = "/var/lib/omp-auth-broker";
      description = "Directory for broker configuration and credentials, must live under /var/lib. ${noAuthenticationWarning}";
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.hasPrefix "/var/lib/" cfg.dataDir && stateDirName != "";
        message = "services.omp-auth-broker.dataDir must be a subdirectory of /var/lib, so systemd's DynamicUser/StateDirectory can own it";
      }
      {
        assertion = undefinedGroups == [ ];
        message = "services.omp-auth-broker.settings.acl.grants uses undefined groups: ${lib.concatStringsSep ", " undefinedGroups}";
      }
    ];

    systemd.services.omp-auth-broker = {
      description = "OMP authentication broker. ${noAuthenticationWarning}";
      after = [ "network.target" ] ++ lib.optional usesLan "network-online.target";
      wants = lib.optional usesLan "network-online.target";
      wantedBy = [ "multi-user.target" ];
      environment.PI_CONFIG_DIR = cfg.dataDir;
      serviceConfig = {
        ExecStart = utils.escapeSystemdExecArgs [
          (lib.getExe cfg.package)
          "serve"
          "--settings"
          (settingsFormat.generate "omp-auth-broker-settings.json" (
            lib.filterAttrs (_: value: value != null) cfg.settings
          ))
        ];
        DynamicUser = true;
        StateDirectory = stateDirName;
        StateDirectoryMode = "0750";
        Restart = "on-failure";
        # The LAN address can appear after network-online.target; the default 100ms delay would hit the start limit first.
        RestartSec = mkIf usesLan "5s";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
          # getifaddrs (os.networkInterfaces) reads the interface list over netlink; OAuth callback servers call it before binding.
          "AF_NETLINK"
        ];
      };
    };
  };
}
