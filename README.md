> ⚠️ **100% vibecoded codebase**

# omp-auth-broker

`omp-auth-broker` is a lightweight, self-hostable version of omp's auth broker. Run the shared OAuth credential vault, the `/v1` broker API, an OpenAI- and Anthropic-compatible inference API, and a web UI without installing the full omp binary.

## Security

> [!CAUTION]
> 🛑 **There is no application authentication on any route.** Use loopback or Tailscale. Do not expose this service directly to a public network.

Without an [ACL](#access-control), anyone who can reach the service can use the UI, `/api/*`, and `/v1/*`. This includes spending your quota through the inference API. Cross-site requests to `/api/*` and the inference API receive `403`, and `/api/*` requests without a JSON content type receive `415`. Those checks are CSRF hardening, not authentication.

## Web UI and vault

Open the server root to manage the shared vault. The UI lists accounts, starts provider OAuth login, removes credentials, and shows account status and expiry. The Usage section reports each credential's provider limits. Client activity shows the calls, tokens and cost of the last 30 days by client, by model or by provider. Merge models counts a model as one across providers, along with its `-1m` variant in GitHub Copilot. A client is a user's device, or all nodes that share the same Tailscale tags, so short-lived CI runners count as one. Click a column header to sort any table.

![The auth broker UI showing connected accounts and usage](docs/screenshots/overview.png)

Usage by provider charts the tokens of the last 30 days, and each provider's share of them. Point at a day to see its numbers.

Recent requests shows the latest 20 requests to the broker, inference included, with repeated ones folded into one row. View all requests opens the whole log at `/requests`, where you can search, filter, sort and page through it. The URL keeps the current view, so you can bookmark it.

![The requests page listing requests with their model, caller, tokens, cost and status](docs/screenshots/requests.png)

Add provider opens a picker listing every registered OAuth provider. OAuth login is available only through the UI's `/api/login`, never through `/v1`. Providers that omp marks as an account risk ask for confirmation first.

<details>
<summary>Add provider screenshot</summary>

![The Add provider picker listing the available OAuth providers](docs/screenshots/add-provider.png)

</details>

The vault is omp's own credential database at `~/.omp/agent/agent.db`. `/v1/*`, except the inference API, is transparently proxied to an in-process upstream broker.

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

## Inference API

Any OpenAI or Anthropic client can call the models of the accounts in the vault:

| Endpoint                    | Format                  |
| --------------------------- | ----------------------- |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses`        | OpenAI Responses        |
| `POST /v1/messages`         | Anthropic Messages      |
| `GET /v1/models`            | OpenAI model list       |

```sh
curl http://127.0.0.1:8765/v1/chat/completions \
    -H 'content-type: application/json' \
    -d '{"model":"claude-sonnet-5","messages":[{"role":"user","content":"Hello"}]}'
```

OpenAI SDKs take `http://127.0.0.1:8765/v1` as the base URL, and Anthropic SDKs `http://127.0.0.1:8765`. The broker ignores the API key a client sends and uses the stored credential, refreshing it or switching accounts when needed. Every format works with every model.

The model picks the provider. A bare ID such as `claude-sonnet-5` goes to the first enabled provider that has the model and an account, in omp's default order, which puts a model's own vendor before resellers. `provider/id`, as listed by `/v1/models`, names the provider. The broker starts with the models bundled with its omp version and asks each provider in the vault for its current list, as omp does. A provider's new model is available once its list is fetched again, at most two hours later, or at once after an account of that provider is added. If a provider doesn't answer, its bundled models stay. Some providers list only what the account may use, which can be fewer models than the bundled catalog has.

Tokens and cost count for the caller in Client activity. `/v1/usage/clients` lists them under the broker's host name, or under the client's own if it sends `x-omp-install-id` and `x-omp-hostname`.

With an [ACL](#access-control), a caller can use the providers granted to it. `/v1/models` lists only those with budget left, and a model that no available provider has answers `404`.

### Fallback models

`X-Fallback-Models` lists models to try, in order, when the one in the request fails:

```sh
curl http://127.0.0.1:8765/v1/chat/completions \
    -H 'content-type: application/json' \
    -H 'x-fallback-models: github-copilot/claude-sonnet-5.5, openrouter/deepseek/deepseek-v4-flash' \
    -d '{"model":"anthropic/claude-sonnet-5-6","messages":[{"role":"user","content":"Hello"}]}'
```

Any error moves on to the next model, including a spent limit and a `400`, which providers also send for a single model's limits. If all of them fail, you get the last error. `model` in the reply names the one that answered. A streamed request falls back only until the stream starts, and most provider errors arrive after that.

### Web search

`POST /v1/chat/completions` accepts `{"type":"web_search"}` in `tools`, as LiteLLM does. The broker runs the searches with omp's web search and returns the finished reply, so the client sees no search calls. This works with every model that can call tools, but not with `"stream": true`.

Searches go to the provider of the model that answers, then to Exa, then to public search engines. Exa and the public engines need no account, and get the search query. With an ACL, searches use only the providers and keys the caller may use. Tokens of a provider's own search count towards the caller's usage, but its fee per search does not.

Some providers do not allow a subscription login in other tools. Check their terms before you point other clients at one.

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

`acl` limits what each Tailscale user or tagged node can use, see [Access control](#access-control). `tailscaleSocket` is the path of tailscaled's socket, `/var/run/tailscale/tailscaled.sock` by default.

`usageApi` enables a read-only usage API on the LAN, described below. It is off by default.

`token` exists because some omp clients insist on setting a token. This broker does not validate it.

## Access control

`acl` gives each caller its own providers, MCP servers and usage limits. The format follows Tailscale grants: grants only add access, and everything that no grant allows is denied.

```json
{
    "hostname": "broker.your-tailnet.ts.net",
    "acl": {
        "groups": { "group:family": ["alice@example.com", "bob@example.com"] },
        "grants": [
            { "src": ["me@example.com"], "dst": ["provider:*", "mcp:*", "broker:admin"] },
            {
                "src": ["group:family"],
                "dst": ["provider:anthropic"],
                "limits": [
                    { "window": "1d", "tokens": 5000000 },
                    { "window": "30d", "costUsd": 50 }
                ]
            },
            { "src": ["group:family"], "dst": ["mcp:https://mcp.linear.app/*"] },
            { "src": ["tag:ci"], "dst": ["provider:openrouter"], "limits": [{ "window": "5h", "requests": 500 }] }
        ]
    }
}
```

| `src`                                | Matches                                              |
| ------------------------------------ | ---------------------------------------------------- |
| `alice@example.com`, `*@example.com` | a Tailscale login, or every login of a domain        |
| `group:family`                       | the logins listed in `groups`                        |
| `tag:ci`                             | nodes with that tag                                  |
| `autogroup:tagged`                   | every tagged node                                    |
| `local`                              | processes on the broker's host that bypass Tailscale |
| `*`                                  | everyone above                                       |

| `dst`                              | Allows                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `provider:anthropic`, `provider:*` | using the shared credentials of a model provider                                          |
| `mcp:https://host/path`, `mcp:*`   | using the shared OAuth login of an MCP server. A trailing `*` matches the rest of the URL |
| `broker:admin`                     | the UI's account management, `/api/*`, adding shared credentials, and everyone's activity |

Unknown keys and selectors stop the broker from starting. Restart it after a change.

### Who the caller is

Reach the broker through Tailscale Serve's HTTPS proxy. Serve adds the user's login to every request, including those omp makes, so clients need no setup. It sends no login for tagged nodes, so the broker asks the local tailscaled for the tags behind the source address. Callers that neither can identify, and Tailscale Funnel requests, are denied.

An ephemeral node counts as its tags, or as its owner if it has none. Tailscale does not tell peers whether a node is ephemeral, so tag such nodes to give them their own rules.

Serve removes these headers from what clients send, but any process on the broker's host can forge them. Another reverse proxy in front of the broker, or Serve in TCP mode, makes identities unreliable.

### Limits

A limit has a sliding `window` (`m`, `h` or `d`, at most 30 days) and at least one of `tokens` (input, output and cache), `requests` and `costUsd`. It applies to the providers in the `dst` of its grant, for each caller separately. Nodes with the same set of tags share one budget, so a new ephemeral node does not get a fresh one. A provider is withheld while a limit is spent, unless another grant also allows it.

Limits are not a hard cap. A connected omp sends model requests straight to the provider and reports usage to the broker about every 10 seconds:

- The broker checks limits before each [inference API](#inference-api) request and counts the usage itself, when the response ends.
- When a limit is spent, the broker takes the credentials away from connected clients. Requests in flight finish.
- A modified client can report less than it used, or keep a token it already has. OAuth tokens stop working when they expire, API keys do not.
- Everything omp reports for a provider counts, including usage with the client's own key.
- An omp `auth-gateway` counts as one caller, whoever uses it.

Without `broker:admin`, `/mcp login` keeps the login on the client's machine, and shared credentials cannot be added or disabled.

The [LAN usage API](#usage-on-the-lan-and-in-home-assistant) has no identities and ignores the ACL.

### Activity

The broker records every request and the reported usage in `auth-broker.activity.db`, next to the vault's `agent` directory, with or without an ACL. It stores the caller, node name, path, status, duration, provider, model, token counts and cost, but no prompts, replies or credentials.

Nothing is deleted until the database outgrows 64 MiB, which is several hundred thousand requests. The broker checks hourly, then drops the oldest requests and usage older than 30 days.

```sh
curl https://broker.your-tailnet.ts.net/api/whoami    # your identity, grants and limits
curl https://broker.your-tailnet.ts.net/api/activity  # usage per client and model, latest requests
curl https://broker.your-tailnet.ts.net/api/usage/daily  # tokens per provider and day
curl 'https://broker.your-tailnet.ts.net/api/requests?status=4&hours=24'  # refused in the last day
```

`/api/requests` takes `search`, `caller`, `path`, `model`, `status` (the first digit), `hours`, `sort`, `order`, `page` and `size`, the same parameters as the `/requests` page.

Callers without `broker:admin` see only their own activity.

## Usage on the LAN and in Home Assistant

A device outside the tailnet can read quota usage from a second listener that serves only `GET /usage`. The UI, `/api/*` and `/v1/*` stay on `127.0.0.1`.

```json
{ "usageApi": { "address": "192.168.1.1", "port": 8766 } }
```

`address` must be a private or loopback IP address of the host. Wildcard and public addresses are refused. `port` defaults to `8766`. Open the port in the host's firewall yourself, on the LAN interface only. There is no authentication: every device on the LAN can read this response. It has no credentials, account names or client host names.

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
    ],
    "providers": {
        "anthropic": { "icon": "<svg fill=\"currentColor\" viewBox=\"0 0 24 24\" …>…</svg>" },
        "openrouter": { "icon": "<svg fill=\"currentColor\" viewBox=\"0 0 24 24\" …>…</svg>" }
    }
}
```

`account` is a hash that tells several accounts of one provider apart. `used`, `limit` and `remaining` are in `unit`. Values the provider does not report are `null`. Limits are cached for 5 minutes, so polling more often gains nothing.

`providers` has an entry for every provider in `last30Days` or `limits`. `icon` is the provider's logo as SVG markup, drawn in `currentColor` so a client can paint it in its own text colour, or `null` for a provider without a logo. `GET /api/providers` on the tailnet has the same `icon` field.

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
                {{ (value_json.limits | selectattr('account', 'eq', 'b81e44d2')
                    | selectattr('label', 'eq', 'Credits') | first).remaining }}
          - name: OpenRouter monthly workspace budget left
            unique_id: omp_openrouter_workspace_monthly_left
            unit_of_measurement: USD
            value_template: >
                {{ (value_json.limits | selectattr('account', 'eq', 'b81e44d2')
                    | selectattr('label', 'eq', 'Workspace budget')
                    | selectattr('window', 'eq', 'monthly') | first).remaining }}
```

### OpenRouter accounts and workspaces

An OpenRouter key belongs to one workspace. Add one key for each account or workspace you want to follow: choose OpenRouter under Add provider and paste the key. omp clients can use every key you add.

Each key reports the remaining credits of its account and every budget enforced on it: `Workspace budget`, `Key limit`, and the member and key budgets set by guardrails. Keys of one account report the same credits. In an organization, only keys created by an admin can read credits.

The UI names each key by its first and last characters, as OpenRouter does. `GET /usage` has only the `account` hash. It stays the same for a key, so compare the amounts once to see which hash is which.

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
    acl = {
      groups."group:family" = [ "alice@example.com" ];
      grants = [
        {
          src = [ "me@example.com" ];
          dst = [ "provider:*" "mcp:*" "broker:admin" ];
        }
        {
          src = [ "group:family" "tag:ci" ];
          dst = [ "provider:anthropic" ];
          limits = [ { window = "1d"; tokens = 5000000; } ];
        }
      ];
    };
  };
};
```

The options under `settings.acl` are typed, so a misspelt option or an undefined group fails the build. `settings` is rendered to a JSON file and passed to `serve --settings`; it is freeform, so other keys pass through. `settings.port` defaults to `8765`, `settings.hostname` to `null`, `settings.mcpOAuth` to `"broker"`, and `settings.acl` and `settings.usageApi` to `null`. `dataDir` defaults to `/var/lib/omp-auth-broker` and sets `PI_CONFIG_DIR`. The service binds to `127.0.0.1`, plus the `settings.usageApi` address if set, and never opens a firewall. It runs as a hardened systemd `DynamicUser`.

For a full walkthrough — provisioning the host, configuring Tailscale with a scoped ACL policy, exposing the broker as a Tailscale Service, and pointing `omp` installs elsewhere at it — see [`docs/getting-started.md`](docs/getting-started.md).
