# TunnelSats for StartOS

<img src="https://raw.githubusercontent.com/Tunnelsats/tunnelsats/ffb4732328045922dc90eb5580654077e8d3f246/images/brand/logos/ts_logo_rectangle.svg" alt="TunnelSats Logo" width="400"/>

A privacy-focused companion package and routing guide for Lightning Network nodes (LND, Core Lightning and Eclair) on StartOS.

## Table of Contents

- [Overview](#overview)
- [Quick Reference for AI Consumers](#quick-reference-for-ai-consumers)
- [Architecture & How It Works](#architecture--how-it-works)
- [Volumes & Mount Points](#volumes--mount-points)
- [Subcontainers](#subcontainers)
- [File Models](#file-models)
- [Actions & Tasks](#actions--tasks)
- [Network & Privacy Disclosure](#network--privacy-disclosure)
- [Development & Testing](#development--testing)
- [License](#license)

## Overview

TunnelSats provides dedicated WireGuard VPN infrastructure specifically designed for Lightning Network nodes (LND, Core Lightning and Eclair). The package features a native storefront for 1-click subscription purchasing and renewals via the Lightning Network, in-process Curve25519 WireGuard keypair generation, on-demand bandwidth telemetry (100GB monthly allowance), and seamless integration with StartOS in-container clearnet VPN routing.

> [!NOTE]
> **Native Storefront & In-Container Clearnet VPN Architecture**:
>
> - **In-Process Keygen**: Generates Curve25519 WireGuard keypairs in-process on your device; private keys never leave your node.
> - **Native Storefront**: Browse plans, generate BOLT11 invoices, and pay directly through StartOS Actions and a Pay Invoice task on your Lightning node (or with any external Lightning wallet).
> - **In-Container Egress Privacy**: The Lightning node owns the WireGuard tunnel directly inside its own container (`wg0` with routing table 51820). Egress policy routing sends outgoing clearnet peer traffic (gossip, handshakes, ping/pong acks) through the tunnel, while hybrid Tor traffic continues across the bridge network. See the kill switch note under [Network & Privacy Disclosure](#network--privacy-disclosure).
> - **No Box-Wide Changes**: Nothing is configured in the StartOS system settings, no config markers, no firewall toggles, and no multi-node port 9735 race. Only the target node's own traffic uses the tunnel.
> - **Bandwidth Telemetry**: Monthly bandwidth allowance per calendar month (the limit TunnelSats reports for your key), synced by the background daemon. The Web Dashboard shows usage, the pace to the end of the month, the paid resets used and what a paid reset gives back now (it sets this month's usage counter to 0; usage also resets for free on the 1st).
> - **Web Dashboard**: Renewal timeline with the reminder dates and an estimated renewal preview, progress steps for pending payments and the node handoff, TunnelSats server regions, and an inbound reachability check. Buy, Renew and Reset Bandwidth can be started from the dashboard (a reset asks for confirmation first and shows what it gives back); every payment is still accepted on the node as a Pay Invoice task.
> - **Sovereign Config Export**: Export your raw `.conf` anytime via the **Export WireGuard Configuration** action.
> - **Renewal Reminders**: A Renew Subscription task is raised when the subscription expires in 7 days or less, updated at 3 days or less, and again once it has expired.

## Quick Reference for AI Consumers

```yaml
package_id: tunnelsats
title: TunnelSats
description: A privacy-focused VPN storefront and manager for Lightning Nodes (LND/CLN/Eclair).
architecture:
  model: native-storefront companion in-container clearnet vpn
  ui_port: 80
  telemetry_daemon: python3 bridge.py
  external_services:
    - https://tunnelsats.com/api/public/v1 (servers, subscription orders and claims, status sync, user-initiated inbound ping test)
volumes:
  - name: main
    path: /data
subcontainers:
  - name: main
    image: tunnelsats
actions:
  - id: import-subscription
    name: Import Subscription
  - id: buy-subscription
    name: Buy Subscription
  - id: renew-subscription
    name: Renew Subscription
  - id: reset-bandwidth
    name: Reset Bandwidth
  - id: export-config
    name: Export WireGuard Configuration
  - id: configure
    name: Configure
  - id: connect-wallet
    name: Connect Wallet
tasks:
  - tunnelsats:renew-subscription (renewal reminder)
  - <node>:clearnet-vpn on lnd / c-lightning / eclair (1-click tunnel on/off prompt, announces the tunnel address)
  - Pay Invoice tasks on the node for Buy / Renew / Reset Bandwidth
```

## Architecture & How It Works

1. **Native Storefront**: Users purchase or renew subscriptions via StartOS Actions (**Buy Subscription** / **Renew Subscription**) or from the Web Dashboard. The Buy action lists the server regions TunnelSats currently offers (with a built-in fallback list if the lookup fails), generates a fresh Curve25519 WireGuard keypair locally, submits an order to `https://tunnelsats.com/api/public/v1`, raises a **Pay Invoice** task on the target Lightning node, and displays the BOLT11 invoice. Once settled, the active `.conf` is provisioned automatically.
2. **Bring Your Own Config**: Users with an existing TunnelSats subscription can paste their `.conf` via the **Import Subscription** action.
3. **In-Container Clearnet VPN & Egress**: The WireGuard tunnel runs directly inside the target Lightning node container (`lnd`, `c-lightning` or `eclair`). Inbound peer connections arrive directly on `<tunnel-ip>:9735` where the daemon is already listening—eliminating host-level port forwards and port 9735 multi-node conflicts. The container's policy routing (`table 51820`) sends all outbound clearnet peer traffic (handshakes, gossip, ping/pong acknowledgments) through the tunnel while it is up (see the kill switch note below), while Tor traffic continues across the bridge network (`eth0`). The operator simply accepts a 1-click task on their node: **"Activate TunnelSats VPN tunnel and advertise clearnet endpoint to the Lightning Network"**.
4. **Subscription Lifecycle & Renewal**: The background daemon monitors subscription expiration, updating the local dashboard, raising StartOS tasks when renewal is required, and posting StartOS notifications 7 and 3 days before expiry, on lapse, when the configured key has no subscription, and when a paid replaced order is recovered without replacing the active tunnel.

## Volumes & Mount Points

| Volume Name | Container Path | Purpose                                                                                        |
| ----------- | -------------- | ---------------------------------------------------------------------------------------------- |
| `main`      | `/data`        | Stores `config.json`, `tunnelsatsv3.conf`, and synchronized metadata (`tunnelsats-meta.json`). |

## Subcontainers

| Subcontainer | Base Image             | Entrypoint             | Purpose                                                                    |
| ------------ | ---------------------- | ---------------------- | -------------------------------------------------------------------------- |
| `main`       | Alpine 3.21 (Python 3) | `docker_entrypoint.sh` | Serves web UI on port 80 and runs the subscription synchronization daemon. |

## File Models

- **`config.json`**: Primary service configuration (`enabled`, `target-node`, `tunnelsats-conf`, `allow-ipv6`).
- **`tunnelsatsv3.conf`**: WireGuard configuration file written to disk when enabled.
- **`tunnelsats-meta.json`**: Cached subscription metadata (`expiresAt`, `lastSync`, `syncSuccess`, `serverDomain`, `vpnPort`, `bandwidth_used_gb`, `bandwidth_limit_gb`, `bandwidth_resets_this_month`, `max_resets_per_month`). The quota fields are only kept while TunnelSats confirms them for the configured key.

## Actions & Tasks

- **Import / Buy / Renew Subscription**, **Reset Bandwidth**: Storefront actions. Keys are generated on the device; invoices are paid through Pay Invoice tasks on the node. Reset Bandwidth asks for confirmation first, because each new request reserves one of the month's resets until its invoice expires.
- **Configure (`configure`)**: Enable/disable TunnelSats, pick the target Lightning node (`lnd`, `cln` or `eclair`), replace the WireGuard configuration, and allow an IPv6 server endpoint to be announced.
- **Export Configuration (`export-config`)**: Displays the stored WireGuard configuration and configurations recovered from paid replaced orders in a masked, copyable modal, each one also downloadable as a `.conf` file. Configure shows a saved configuration the same way. Recovered configurations are retained in `tunnelsats-meta.json` under `recoveredOrderConfigs`, keyed by payment hash, and included in backups. They never reach the dashboard. A recovered order becomes the active tunnel only on a box with no tunnel to replace (none provisioned before and none stored, including imported ones and one switched off in Configure); otherwise the active tunnel stays, a one-time StartOS notification announces the recovery (if TunnelSats is switched off, once it is switched on again), and Import Subscription activates a recovered configuration.
- **Invoice Replacement**: Up to five unresolved replaced orders retain their private keys in `previousPendingOrders`. Buy refuses another replacement when this queue is full. Only the settlement watcher retires entries after querying payment status; invoice expiry alone does not discard a key.
- **Connect Wallet (`connect-wallet`)**: Optional, off by default. Connects or disconnects a Nostr Wallet Connect (NIP-47) wallet for automatic renewal before expiry, with an auto-renew duration and an optional setting to route wallet traffic through Tor (which then makes Tor 0.4.9.11:2 or later a running dependency). If a payment can't be made, renewal falls back to a Pay Invoice task on the node. Match Last Purchase and its price history change only after payment is received, not when an unpaid invoice is created. The NWC secret is excluded from backups.
- **Automated Tasks**:
  - `tunnelsats:renew-subscription`: Raised (Important) when the confirmed expiry is `<= 7 days` away, updated at `<= 3 days` and on expiry. Cleared once a renewal is confirmed.
  - `<node>:clearnet-vpn` (on `lnd`, `c-lightning` or `eclair`): the on-task asks the target node, with 1 click, to run the tunnel and announce its public endpoint (`<VPN_IP>:<VPN_PORT>`); the off-task asks a node that used the tunnel before to turn it off.
  - `tunnelsats:unknown-key`: Raised (Important, opens Import Subscription) when TunnelSats has no subscription for the configured key. Cleared once the key is confirmed or replaced.
  - When the TunnelSats API reports a new forwarded port for the key, the stored configuration's port marker is updated and the node's `clearnet-vpn` task is raised again with the new announce address (active once the API returns the port).
  - Task keys of earlier versions (`tunnelsats:configure`, `tunnelsats:import-subscription`, `lnd:custom-external-host-config`, `c-lightning:config`) are cleared on every run.

## Network & Privacy Disclosure

- **TunnelSats API**: All calls go to `https://tunnelsats.com/api/public/v1`:
  - `subscription/status` (background sync): sends your WireGuard public key and receives expiry, bandwidth usage, the monthly limit and the paid reset count.
  - `subscription/create`, `subscription/renew`, `subscription/bandwidth-reset`, `subscription/{paymentHash}`, `subscription/claim` (Buy / Renew / Reset Bandwidth): order creation, payment status and provisioning.
  - `servers` (public server list, no node data sent): queried when the Buy action opens, and by the dashboard's region cards through the bridge, which caches the list for 60 seconds; a failed lookup keeps showing the last list and is retried after 15 seconds. The listed status is not a live health check; see the TunnelSats status page.
  - `ping/test` (only when you press **Check inbound reachability** on the dashboard; at most 2 checks per 60 seconds): sends your node public key and the server address and port from your configuration, and TunnelSats tries to open a Lightning connection to your node through that address. It only shows that inbound connections reach your node; it does not verify outbound VPN egress. The node public key is kept only in your browser's local storage, never on the node.
- **Routing**: The tunnel runs inside the node container, and outbound clearnet peer traffic is sent through it while `wg0` is up. IPv6 routing is decided by the node package: current builds send IPv6 through the tunnel when `AllowedIPs` include `::/0`, and block it otherwise (custom-port IPv6 peer reachability through the tunnel for Eclair requires **Eclair `>= 0.14.6:8`**). **Allow IPv6 Endpoint** only lets TunnelSats hand the node an IPv6 server endpoint to announce.
- **Wallet & Passthrough Port Routing (gRPC / Watchtower)**: Reverse-proxied HTTP/HTTPS bindings (**LND REST `8080`**, **CLN CLNrest `3010`**, **CLN Web UI `4500`**, **Eclair API `8080`**), **Tor (`.onion`)**, and **StartOS companion apps** (ThunderHub, RTL, Mempool, LNbits, Alby Hub, BTCPay) arrive from the on-link `lxcbr0` container bridge (`10.0.3.0/24`) and work across all supported versions while `wg0` is up. Direct passthrough ports (**LND gRPC `10009`**, **LND Watchtower `9911`**, **CLN gRPC `2106`**, and **CLN TEOS Watchtower `9814`**) also work from LAN, `.local`, Tailscale, StartTunnel, and WAN clients on **LND `>= 0.21.8-beta:7`** and **Core Lightning `>= 26.6.10:15`** via symmetric `eth0` reply routing (outbound node traffic remains routed through `wg0`). On older node package releases, those direct passthrough ports time out from off-bridge clients; update your Lightning node package, or connect Zeus and other remote wallets over **LND REST (`8080`)**, **CLNrest (`3010`)**, or **Tor (`.onion`)**.
- **Kill Switch**: The tunnel and its routing belong to your Lightning node package, not to TunnelSats. The node package versions this package requires keep a blackhole fallback in their routing table (StartOS enforces the minimum version for the node you select): if `wg0` goes down, is removed or loses its server, clearnet traffic is dropped instead of leaving through your home connection, and at startup the node waits for the tunnel before connecting to peers. Tor traffic keeps working. Turning the tunnel off on purpose (disable TunnelSats in Configure, then accept the node's task to turn off the TunnelSats tunnel) returns clearnet traffic to your home connection.

## Development & Testing

```bash
# Run all tests (TypeScript, Python, BATS); needs python3 and wireguard-tools' `wg`
npm run test:all

# Typecheck, SDK lint, format check and bundle
rm -rf javascript && make javascript/index.js
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
