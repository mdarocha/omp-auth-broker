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
  noAuthenticationWarning = "The broker provides no application authentication; expose it only through trusted network controls.";
  settingsFormat = pkgs.formats.json { };
  usesLan = cfg.settings.usageApi != null;
  usesManagementKey = cfg.settings.openRouter != null;
  managementKeyCredential = "openrouter-management-key";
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

          openRouter = mkOption {
            type = types.nullOr (
              types.submodule {
                options.managementKeyFile = mkOption {
                  # Not types.path: a path literal would be copied to the world-readable store.
                  type = types.str;
                  example = "/run/secrets/openrouter-management-key";
                  description = "File with a read-only, organization-scoped OpenRouter management key, read by systemd as root and passed to the service as a credential.";
                };
              }
            );
            default = null;
            description = "Report the budgets and key limits of every OpenRouter workspace. Without it, only the connected keys' own budgets and the account's credits are reported.";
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
            lib.filterAttrs (_: value: value != null) (
              cfg.settings
              // lib.optionalAttrs usesManagementKey {
                openRouter.managementKeyFile = "/run/credentials/omp-auth-broker.service/${managementKeyCredential}";
              }
            )
          ))
        ];
        LoadCredential =
          lib.optional usesManagementKey "${managementKeyCredential}:${cfg.settings.openRouter.managementKeyFile}";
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
