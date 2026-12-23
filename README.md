> ⚠️ **100% vibecoded codebase**

# omp-auth-broker

`omp-auth-broker` is a lightweight, self-hostable version of omp's auth broker. Run the shared OAuth credential vault, the `/v1` broker API, and a web UI without installing the full omp binary.

## Security

> [!CAUTION]
> 🛑 **There is no application authentication on any route.** Network reachability is the only gate: use loopback or Tailscale. Do not expose this service directly to a public network.

Anyone who can reach the service can use the UI, `/api/*`, and `/v1/*`. Cross-site requests to `/api/*` receive `403`, and requests without a JSON content type receive `415`. Those checks are CSRF hardening, not authentication.

## Web UI and vault

Open the server root to manage the shared vault. The UI lists accounts, starts provider OAuth login, removes credentials, and shows account status and expiry. The Usage section reports per-credential provider limits and per-client request and token totals for the last 30 days.

![The auth broker UI showing connected accounts and usage](docs/screenshots/overview.png)

Add provider opens a picker listing every registered OAuth provider. OAuth login is available only through the UI's `/api/login`, never through `/v1`. Providers that omp marks as an account risk ask for confirmation first.

<details>
<summary>Add provider screenshot</summary>

![The Add provider picker listing the available OAuth providers](docs/screenshots/add-provider.png)

</details>

The vault is omp's own credential database at `~/.omp/agent/agent.db`. `/v1/*` is transparently proxied to an in-process upstream broker.

### Disabling a provider

The power button on an account disables its whole provider for every client. The broker stops serving the provider's credentials and refuses new ones, but keeps them in the vault. **Enable** in the Disabled providers list restores them.

Connected clients see the change through the normal snapshot updates. omp's `auth-gateway` drops the provider from `/v1/models` and rejects requests for its models at its next credential poll, about 10 seconds later. Some limits:

- A client that cannot reach the broker keeps using its cached snapshot until the cache expires. The change applies once it reconnects.
- Access tokens a client already holds are not revoked, and requests in flight finish.
- Keys a client has locally (environment variables or its own `agent.db`) are not affected.
- OAuth tokens are not refreshed while their provider is disabled, so a long pause can require a new login.

The same switch is available over HTTP, for any provider ID:

```sh
curl -H 'content-type: application/json' -d '{"provider":"anthropic"}' http://127.0.0.1:8765/api/providers/disable
curl -H 'content-type: application/json' -d '{"provider":"anthropic"}' http://127.0.0.1:8765/api/providers/enable
curl http://127.0.0.1:8765/api/providers/disabled
```

## CLI

```sh
omp-auth-broker serve --settings=/etc/omp-auth-broker/settings.json
omp-auth-broker token
```

`serve` starts the broker on `127.0.0.1`, port `8765` by default. That address cannot be changed; `--settings=<path>` reads a JSON settings file that sets the options below. Reach the broker from other machines through Tailscale or another gateway that restricts who can connect, never by binding a public interface.

Settings file keys:

```json
{ "port": 8765, "hostname": "broker.your-tailnet.ts.net", "mcpOAuth": "broker" }
```

`hostname` is the external name allowed in the `Host` header. Loopback names are always allowed; anything else is refused with `421`. This blocks DNS rebinding, where a hostname an attacker controls resolves to your bind address so their page becomes same-origin. It is not authentication.

`mcpOAuth` decides where omp keeps `/mcp login` credentials when it uses this broker:

- `"broker"` (default) stores them in the shared vault. Every client can use the login, and the broker refreshes it. Clients also receive the MCP client secret, if there is one.
- `"client"` leaves them in the `agent.db` of the machine that logged in, while provider credentials stay on the broker. MCP credentials already in the vault are hidden, not deleted. Log in again with `/mcp login` on each machine.

With `"client"`, `omp auth-broker migrate --include-oauth` still prints `uploaded` for MCP credentials, although the broker does not store them.

`usageApi` enables a read-only usage API on the LAN, described below. It is off by default.

`openRouter` adds the budgets of all your OpenRouter workspaces to the usage data, described below.

`token` exists because some omp clients insist on setting a token. This broker does not validate it.

## Usage on the LAN and in Home Assistant

A device outside the tailnet can read quota usage from a second listener that serves only `GET /usage`. The UI, `/api/*` and `/v1/*` stay on `127.0.0.1`.

```json
{ "usageApi": { "address": "192.168.1.1", "port": 8766 } }
```

`address` must be a private or loopback IP address of the host. Wildcard and public addresses are refused. `port` defaults to `8766`. Open the port in the host's firewall yourself, on the LAN interface only. There is no authentication: every device on the LAN can read this response. It has no credentials, account names or client host names. With OpenRouter connected, it does contain workspace names, key names, balances and budgets.

```json
{
    "generatedAt": "2026-01-05T09:00:00.000Z",
    "last30Days": { "anthropic": { "costUsd": 6.42, "requests": 128, "tokens": 806900 } },
    "limits": [
        {
            "account": "3f9a1c07",
            "label": "Claude 5 Hour",
            "limit": 100,
            "provider": "anthropic",
            "remaining": 38,
            "resetsAt": "2026-01-05T12:00:00.000Z",
            "status": "ok",
            "unit": "percent",
            "used": 62,
            "usedPercent": 62,
            "window": "5h"
        },
        {
            "account": "b81e44d2",
            "label": "Credits",
            "limit": null,
            "provider": "openrouter",
            "remaining": 12.5,
            "resetsAt": null,
            "status": "ok",
            "unit": "usd",
            "used": null,
            "usedPercent": null,
            "window": null
        }
    ]
}
```

`account` is a hash that tells several accounts of one provider apart. `used`, `limit` and `remaining` are in `unit`. Values the provider does not report are `null`. Limits are cached for 5 minutes, so polling more often gains nothing.

In Home Assistant, read it with the [RESTful integration](https://www.home-assistant.io/integrations/rest/). Check `/usage` for the provider and window names of your accounts:

```yaml
rest:
    - resource: http://192.168.1.1:8766/usage
      scan_interval: 300
      sensor:
          - name: Claude 5 hour usage
            unique_id: omp_anthropic_5h_used
            unit_of_measurement: "%"
            state_class: measurement
            value_template: >
                {{ (value_json.limits | selectattr('provider', 'eq', 'anthropic')
                    | selectattr('window', 'eq', '5h') | first).usedPercent }}
          - name: Claude 5 hour reset
            unique_id: omp_anthropic_5h_reset
            device_class: timestamp
            value_template: >
                {{ (value_json.limits | selectattr('provider', 'eq', 'anthropic')
                    | selectattr('window', 'eq', '5h') | first).resetsAt }}
          - name: Claude cost, 30 days
            unique_id: omp_anthropic_cost_30d
            unit_of_measurement: USD
            value_template: "{{ value_json.last30Days.anthropic.costUsd | round(2) }}"
          - name: OpenRouter credits
            unique_id: omp_openrouter_credits
            unit_of_measurement: USD
            value_template: >
                {{ (value_json.limits | selectattr('provider', 'eq', 'openrouter')
                    | selectattr('label', 'eq', 'Credits') | first).remaining }}
          - name: OpenRouter Research budget left
            unique_id: omp_openrouter_research_monthly_left
            unit_of_measurement: USD
            value_template: >
                {{ (value_json.limits | selectattr('label', 'eq', 'Workspace budget (Research)')
                    | selectattr('window', 'eq', 'monthly') | first).remaining }}
```

### OpenRouter budgets

A connected OpenRouter key reports the account's remaining credits and every budget enforced on that key: its own limit, its workspace's budgets, and member or key budgets from guardrails. You can connect several keys. The UI and omp's `/usage` show the same data.

To see all workspaces, create a [management key](https://openrouter.ai/docs/guides/overview/auth/management-api-keys) with organization scope and **Read only** access, and put it in a file only the broker can read:

```json
{ "openRouter": { "managementKeyFile": "/run/secrets/openrouter-management-key" } }
```

This adds the budgets of each workspace and the limit of each active key. The management key must belong to the same account as a connected key. The broker keeps it out of the vault, because clients can read the vault. Restart the broker after changing the file. In the NixOS module the setting is `settings.openRouter.managementKeyFile`, and systemd passes the file to the service.

- OpenRouter lists workspace budgets without their spend. The broker uses the exact number for the workspaces of connected keys, and adds up the spend of the listed keys for the others. Spend of deleted keys is missing from that sum.
- Guardrail budgets are shown only for connected keys.
- Without a management key, workspaces appear under the first 8 characters of their ID.

## Development

```sh
bun install
bun run dev
bun run check
bun run lint
bun run format
bun run test
```

`bun run dev` reads your existing `~/.omp/agent/agent.db`, so the accounts you already authorised in omp show up immediately and stay usable from the CLI — no import or copy step. Both processes talk to the same SQLite file, so log in or remove a provider from either side and the other sees it.

To leave that vault untouched, point the broker at a throwaway one:

```sh
PI_CONFIG_DIR=/tmp/omp-broker-dev bun run dev
```

`bun run test` needs `CHROME_BIN`; the devenv shell exports it automatically.

## Nix

```sh
nix build
./result/bin/omp-auth-broker serve
nix build .#screenshots
nix flake check --no-pure-eval
devenv test
```

`nix flake check --no-pure-eval` builds and runs the full browser e2e suite inside the Nix sandbox (`checks.e2e`) — no host network, no ambient toolchain. `nix build .#screenshots` runs only the screenshot capture in that same sandbox and writes `overview.png`/`add-provider.png` to `result/`; CI copies them back into `docs/screenshots`. Both commands exercise the identical hermetic environment locally and in CI.

The Nix dependency closure is derived from `bun.lock` automatically. There is no hash to regenerate when dependencies change. This uses import-from-derivation (IFD), so IFD must be allowed.

## NixOS module

Import `nixosModules.default` from the flake. The module has exactly four options:

```nix
services.omp-auth-broker = {
  enable = true;
  package = omp-auth-broker.packages.${pkgs.stdenv.hostPlatform.system}.default;
  dataDir = "/var/lib/omp-auth-broker";
  settings = {
    port = 8765;
    hostname = "broker.your-tailnet.ts.net";
  };
};
```

`settings` is rendered to a JSON file and passed to `serve --settings`; it is freeform, so other keys pass through. `settings.port` defaults to `8765`, `settings.hostname` to `null`, `settings.mcpOAuth` to `"broker"`, and `settings.usageApi` and `settings.openRouter` to `null`. `dataDir` defaults to `/var/lib/omp-auth-broker` and sets `PI_CONFIG_DIR`. The service binds to `127.0.0.1`, plus the `settings.usageApi` address if set, and never opens a firewall. It runs as a hardened systemd `DynamicUser`.

For a full walkthrough — provisioning the host, configuring Tailscale with a scoped ACL policy, exposing the broker as a Tailscale Service, and pointing `omp` installs elsewhere at it — see [`docs/getting-started.md`](docs/getting-started.md).
