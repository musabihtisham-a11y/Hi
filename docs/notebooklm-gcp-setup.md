# Always-on NotebookLM MCP on Google Cloud (free tier)

## Context

Goal: Claude (phone, claude.ai/code cloud sessions) can reach my NotebookLM notebooks **while my laptop is off**.

Today notebooklm-py runs only as a Claude desktop extension on the laptop, so it dies when the laptop sleeps. Plan: run a separate copy on a Google Cloud **Always Free e2-micro VM**, expose it through a **Cloudflare Tunnel**, protect it with **Google sign-in**, and add it to Claude as a **custom connector**.

Status (2026-12-16): **live**. Claude connects to `https://notebooklm.tail8d34c8.ts.net/mcp`. The Cloudflare parts below are the original plan, replaced by Tailscale Funnel; see "Current setup".

```
Claude ──HTTPS──▶ Cloudflare (Access / Google sign-in) ──▶ Tunnel ──▶ e2-micro VM: notebooklm-py MCP (localhost) ──cookies──▶ NotebookLM
```

Two separate logins, don't confuse them:

| Login | Purpose | How |
|---|---|---|
| A. Me / Claude → my server | Keep strangers out | Cloudflare Access or Google OAuth (step 7) |
| B. My server → NotebookLM | Act as me in NotebookLM | notebooklm-py browser cookies (step 3). NotebookLM has no official API or OAuth scope, so OAuth can't replace this. |

## Update 2026-12-07: reuse the WhatsApp connector's setup

The VM "running on my Google Cloud" is the **WhatsApp connector VM (`wa-bridge`)**, set up in earlier laptop sessions ("WhatsApp connector Google Cloud deployment", "WhatsApp MCP bridge setup"). It already has the networking this plan was aiming for:

- External IPv4 removed (2026-12-07); runs on a free external IPv6 address. Services still work.
- SSH only via IAP: `gcloud compute ssh wa-bridge --tunnel-through-iap`. gcloud is installed on the laptop; see the laptop's memory note `wa-bridge-ssh-iap` for the exact path and config.
- Exposed to Claude through **Tailscale Funnel** (a `*.ts.net` HTTPS URL), locked with a passphrase (unauthenticated requests get 401). There's no Cloudflare and no domain needed.
- The full WhatsApp plan is on the laptop: `C:\Users\<me>\.claude\plans\sunny-gathering-tower-*.md`.

**Revised approach:** copy the WhatsApp pattern instead of Cloudflare. Run notebooklm-py on the same VM if memory allows (check `free -m` first, since e2-micro has 1 GB and the WhatsApp bridge and connector already use some of it), and expose it with Tailscale Funnel on a different path or port with its own passphrase. Steps 1, 5 and 6 below are therefore already done, or get replaced by Tailscale. The VM is IPv6-only, so install uv via `pipx install uv` (PyPI works over IPv6; GitHub doesn't).

## Current setup (2026-12-16)

```
Claude ──HTTPS :443──▶ Tailscale Funnel (notebooklm.tail8d34c8.ts.net) ──▶ tailscaled-nlm ──▶ 127.0.0.1:9420 (nlm-mcp) ──cookies──▶ NotebookLM
```

- **Why a second Tailscale copy:** adding the `:8443` address to Claude failed because connectors only support port 443, and WhatsApp already uses 443 on `wa-bridge.tail8d34c8.ts.net`. The second copy gives NotebookLM its own name, so its own port 443.
- **Service:** `tailscaled-nlm` (userspace networking, state in `/var/lib/tailscale-nlm`, MemoryMax=200M, starts on boot).
- **Always pass its socket** for NotebookLM; without it, `tailscale` commands act on WhatsApp's copy:
  `sudo tailscale --socket=/run/tailscale-nlm/tailscaled.sock funnel status`
- **Funnel:** turned on with `funnel --bg 9420` on that socket. The old `:8443` Funnel on `wa-bridge` is off.
- **Sign-in address:** `NOTEBOOKLM_MCP_OAUTH_BASE_URL=https://notebooklm.tail8d34c8.ts.net` in `/etc/notebooklm-mcp.env` (no port or path; must match the public name). Restart `nlm-mcp` after changing it.
- **Health check:** `/mcp` on both `notebooklm` and `wa-bridge` should return 401 without signing in.

## Review of the networking ideas

1. **Drop the external IPv4: yes, with a catch.**
   - In-use external IPv4 is billed at roughly $0.005/hr, about $3.65 a month.
   - Without it, the VM has **no outbound internet**: no apt, no PyPI, no Google, no Cloudflare.
   - Cloud NAT would fix that but costs money.
   - So dropping IPv4 only works **together with IPv6** (point 3).
2. **SSH through IAP: good, and free.**
   - Needs a firewall rule allowing ingress from `35.235.240.0/20` on tcp:22.
   - My account needs the *IAP-secured Tunnel User* role.
   - Command: `gcloud compute ssh VM_NAME --zone ZONE --tunnel-through-iap`
3. **IPv6 / outbound tunnel: half right.**
   - An external IPv6 address has no hourly charge **and gives outbound internet**. That's the real fix.
   - A Cloudflare Tunnel or Tailscale does **not** give the VM internet access; it *needs* outbound internet to work. Its job is to expose the MCP server **without opening inbound ports**.
   - IPv6 gotchas:
     - The subnet must be **dual-stack**. Auto-mode VPCs can't do that, so the network may need converting to custom mode, which can't be undone. Changing the VM's network interface may require stopping the VM.
     - **github.com has no IPv6**, so the official `uv` install script fails. Install uv from PyPI instead (`pipx install uv`).
     - Debian mirrors, PyPI, Google and Cloudflare all work over IPv6.
   - **Simplest route:** keep IPv4 for the hour or two of installing (costs pennies), then switch to IPv6-only. Runtime traffic (Google and Cloudflare) works over IPv6.

## Checklist

| # | Step | Status |
|---|---|---|
| 0 | Confirm the VM: region us-central1, us-west1 or us-east1; e2-micro; standard persistent disk of 30 GB or less; note whether external IPv4 is attached. Set a **£1 budget alert**. | ✅ 2026-12-09: wa-bridge, e2-micro, us-east1-b, 30 GB, no IPv4, £1 budget |
| 1 | Firewall: deny all inbound except IAP SSH (`35.235.240.0/20`, tcp:22). SSH only with `--tunnel-through-iap`. | ✅ IAP rule exists; no IPv4 and no IPv6 ingress rules, so nothing else reaches the VM |
| 2 | Install while IPv4 is still on: a non-root service user, `pipx` then `uv`, `notebooklm-py[mcp]`, cloudflared (Cloudflare's apt repo), unattended-upgrades. | ✅ 2026-12-09: user `nlm`, notebooklm-py 0.8.6 via existing uv + system Python 3.11 (no cloudflared) |
| 3 | NotebookLM login: on the laptop, create a **separate profile** with `notebooklm login`, then copy its `storage_state.json` to the VM myself and `chmod 600` it for the service user. | ✅ 2026-12-09: profile `vm` on VM (nlm, 600); service up, reaches NotebookLM, ~140 MB; unauthenticated `/mcp` → 401 |
| 4 | MCP over HTTP, on **localhost only**: use notebooklm-py's HTTP transport if it has one, otherwise wrap it with `mcp-proxy` or `supergateway`. Run it as a systemd service with `Restart=always`. | ✅ built-in HTTP on 127.0.0.1:9420, unit `nlm-mcp` enabled (MemoryMax=300M), starts once the login file exists; config in `/etc/notebooklm-mcp.env` (root 600) |
| 5 | Switch the network: make the subnet dual-stack, give the VM an external IPv6 address, set External IPv4 to **None**. Check from the VM: `curl -6 https://pypi.org`, `curl https://notebooklm.google.com`. | ✅ done for WhatsApp (IPv6-only) |
| 6 | Cloudflare Tunnel: a **named** tunnel on my domain (quick tunnels won't do), cloudflared as a systemd service pointing at the localhost MCP port, `--edge-ip-version auto`. | ➖ replaced by Tailscale Funnel on :443, via a second Tailscale copy (`tailscaled-nlm`) |
| 7 | Who may connect. **A (try first):** Cloudflare Access with Google as the sign-in method, only my email. **B (fallback):** if Claude's connector can't complete the Access sign-in, Google OAuth on the VM using FastMCP's Google provider, with a client from APIs & Services → Credentials. The client secret stays on the VM only. | ✅ notebooklm-py's built-in password OAuth; Funnel `https://notebooklm.tail8d34c8.ts.net` → :9420 |
| 8 | Add the tunnel URL to Claude as a custom connector. Test with `server_info`, then `notebook_list`. | ✅ 2026-12-16: connected at `https://notebooklm.tail8d34c8.ts.net/mcp`; both tests passed |
| 9 | Keep Google security alerts on. Cookies used from a data-centre address may trigger alerts or need re-login more often. | ⬜ ongoing |

## Rules

- **Never reuse the laptop extension's `default` profile** on the VM. Two servers sharing one login file corrupt it.
- **Never paste** cookies, `storage_state.json`, OAuth client secrets or tunnel tokens into any chat, Gemini included.
- Don't use the master-token (headless) login. It's a durable full-account credential that survives password changes.
- Before creating anything, check cost claims against Google's free-tier page. The rules change.

## Resume in a new session

1. Start a Claude Code session on the repo `musabihtisham-a11y/Hi`, branch `claude/offline-project-context-github-v36kv5`.
2. Say: *"Read docs/notebooklm-gcp-setup.md and continue from step 0."*
3. Claude can't reach my Google Cloud account from a cloud session. Claude writes the exact commands, I run them in Cloud Shell or over SSH and paste back the output (never secrets), and Claude updates the Status column here.

## Prompt for Gemini Cloud Assist (updated)

```
I have an Always Free e2-micro VM already running on Google Cloud. I want to finish setting it up and stay at £0/month. Guide me one step at a time and wait for me to confirm each step. Give exact gcloud commands (I use Cloud Shell) or console click paths.

Goal: host "notebooklm-py" (open-source Python client for Google NotebookLM, from PyPI) as an MCP server on localhost, exposed over HTTPS only through a Cloudflare Tunnel. No inbound ports open except SSH via IAP.

Steps:
1. Check my VM against Always Free limits (region us-central1/us-west1/us-east1, e2-micro, standard persistent disk ≤30 GB) and flag anything that could cost money. Help me set a £1 budget alert.
2. Firewall: allow only IAP SSH (35.235.240.0/20, tcp:22), deny all other inbound. Make sure my account has the IAP-secured Tunnel User role.
3. While the VM still has external IPv4: create a non-root service user, install pipx, install uv via pipx (not the GitHub install script), install notebooklm-py with its MCP extra, install cloudflared from Cloudflare's apt repository, enable unattended-upgrades.
4. Tell me where to put a login state file I will copy over myself, and how to make it readable only by the service user. Never ask me to paste credentials into this chat.
5. Run the MCP server over HTTP on localhost as a systemd service with Restart=always. If it only supports stdio, help me wrap it with mcp-proxy or supergateway.
6. Switch networking to avoid the IPv4 charge: make my subnet dual-stack (tell me if my VPC is auto-mode and must be converted to custom mode, and that this can't be undone), give the VM an external IPv6 address, then set External IPv4 to None. Tell me if the VM must be stopped for this. Then verify outbound access over IPv6 to pypi.org, notebooklm.google.com and Cloudflare.
7. Run cloudflared as a systemd service for a named tunnel pointing at the local MCP port, with --edge-ip-version auto. I'll do the Cloudflare dashboard side; tell me which values I'll need there.
8. End with a checklist confirming it all runs and I'm still within the free tier.
```
