<p align="center">
  <img src="assets/banner.svg" alt="Relayline: keep Claude sessions running across a pool of accounts" width="100%">
</p>

<p align="center">
  <a href="https://github.com/nguyenvanduocit/paseo-relayline/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/nguyenvanduocit/paseo-relayline?style=flat-square&color=2f9e63&label=release"></a>
  <a href="https://github.com/nguyenvanduocit/paseo-relayline/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/nguyenvanduocit/paseo-relayline/ci.yml?branch=main&style=flat-square&label=ci"></a>
  <a href="https://paseo.sh/plugins/nguyenvanduocit/relayline"><img alt="Paseo plugin registry" src="https://img.shields.io/badge/paseo-registry-2f9e63?style=flat-square"></a>
  <img alt="Paseo version" src="https://img.shields.io/badge/paseo-%E2%89%A50.16.1-1d2320?style=flat-square">
  <img alt="Platforms" src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-1d2320?style=flat-square">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/nguyenvanduocit/paseo-relayline?style=flat-square&color=1d2320"></a>
</p>

<p align="center">
  <b>Relayline</b> keeps a pool of Claude accounts ready for <a href="https://paseo.sh">Paseo</a>.<br>
  When an account hits its limit, the running Claude Code session moves to another account in the same conversation.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#data-and-host-access">Data and host access</a> ·
  <a href="#development">Development</a>
</p>

---

<p align="center">
  <img src="assets/accounts.png" alt="The Claude accounts page lists each account with its status and remaining quota" width="760">
</p>

## Features

| | |
|---|---|
| 🔁 **Live account switching** | Moves a running Claude Code process to another account without restarting it. The conversation and its configuration folder stay in place. |
| 📡 **Rate-limit probes** | Sends each account a one-token Haiku request about every five minutes, one account at a time, to learn its 5-hour and weekly usage and when each resets. |
| 🧭 **Failover that avoids limited accounts** | Before switching, Relayline probes the candidate and picks the account with the most room left. It skips any account that is also limited. |
| ⏳ **Cooldown until the real reset** | A limited account shows **Limited until …** with Anthropic's reset time, and Relayline probes it again only after that time. |
| 🧑‍💻 **Guided token setup** | Runs the official `claude setup-token` on the host. You approve the sign-in and paste the code. |
| 🔐 **Encrypted backups** | Exports and restores account names, tokens and pause status, encrypted with scrypt and AES-256-GCM. |
| 🩹 **Turn recovery** | Offers to continue an interrupted turn, or continues it automatically when that is safe. |

## Install

Requires Paseo 0.16.1 or newer. Live switching also requires Claude Code and Python 3 on a macOS or Linux host.

```sh
paseo plugin add nguyenvanduocit/relayline
```

To install a tagged release from GitHub instead:

```sh
paseo plugin install git:nguyenvanduocit/paseo-relayline --ref v1.4.2
```

Then:

1. Open **Relayline** in the sidebar.
2. Add accounts. Use **Add account → Create token with Claude Code**, paste an existing OAuth setup token, or choose **Import from ZeroSub**.
3. Choose **Enable** under **Live switching**. New managed Claude sessions join the pool. To add an existing session, reopen it while it is idle.
4. In **Settings**, set **New Claude sessions** to **Spread new sessions** or **Reuse last working account**.

If you are replacing ZeroSub, disable its plugin after the import, so that only one plugin routes Claude accounts on the host.

<table>
  <tr>
    <td width="50%"><img src="assets/add-account.png" alt="Adding an account with a name, an optional token and the Create token with Claude Code action"></td>
    <td width="50%"><img src="assets/settings.png" alt="Settings for account routing and interrupted-turn recovery"></td>
  </tr>
  <tr>
    <td align="center"><sub>Add an account, or create a token with Claude Code</sub></td>
    <td align="center"><sub>Routing and recovery settings</sub></td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
  P[Probe scheduler] -- one account per slot --> A[(Account pool)]
  A -- ready, most headroom --> S[New Claude session]
  S -- limit or auth failure --> F{Failover}
  F -- probe candidate --> A
  F -- confirmed --> L[Live token update over a private socket]
  L --> S
```

### Probe scheduling

- Each tick probes at most one due account. Probes are spaced 5 to 30 seconds apart, with jitter, so a pool of 20 accounts is covered in about four minutes rather than in one burst.
- Each account has its own next check:

  | Account state | Next probe |
  |---|---|
  | Normal use | about 5 minutes |
  | 90% or more of a window used | 3 minutes |
  | Under 50% used and not assigned to a session | 8 minutes |
  | Rate limited | just after its reset (at least 5 minutes, at most 6 hours) |
  | Token rejected | 6 hours |
  | Network error | backs off from 5 to 60 minutes |

- Probes count toward the account's usage, at a few tokens each.

### Routing

- **Spread new sessions** prefers the account that manages the fewest live sessions. **Reuse last working account** keeps new sessions on the last account that worked.
- New sessions avoid accounts that have used 90% or more of a window, as long as another account has room.
- **Pause** takes an account out of automatic selection.
- In Claude chat, the **Claude account** pill opens an account picker with quota for each account. A switch takes effect on the next model request.

### Turn recovery

For temporary provider failures, Relayline can add a **Continue** action to the timeline. **Continue automatically when safe** sends one delayed follow-up, but only when the turn shows one prompt, no tool calls and no partial reply. **Record only** keeps the diagnosis without continuing.

## Account backups

<img align="right" src="assets/backup.png" alt="Restore from backup and Create backup panels" width="380">

Open **Backup & restore** on the accounts page.

- **Create backup** encrypts account names, tokens and pause status with your password, which must be at least 12 characters. You can download the file or copy the encrypted text.
- **Restore from backup** is always shown, even on an empty pool. It adds accounts and skips tokens that are already in the pool.

Backups do not include host settings, session assignments or quota readings.

<br clear="right">

## Data and host access

- Token records are stored on the Paseo host under the Paseo home folder, in a file only your user can read. The client receives account names, health and quota, never token values.
- Tokens are sent only to `api.anthropic.com`, for probes and quota checks, and to the local Claude Code process.
- Guided setup runs Claude Code in a temporary profile and deletes the profile when the command ends.
- Enabling live switching copies Relayline's Python launcher into its data folder and changes Paseo's Claude launch command. Token updates go through a private Unix socket for each session, using Claude Code's stream-JSON control frame.
- Turn recovery reads the latest turn to classify the failure, and may send a fixed continuation prompt to the same agent.

To stop routing, set **New Claude sessions** to **Off**. Before uninstalling, restore Paseo's default Claude command in its provider settings.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Paseo compiles the source when the plugin is installed. The Python bridge uses only the standard library. During development, install the plugin from its folder and run `paseo plugin reload relayline` after each change.

Relayline's live Claude transport includes MIT-licensed code derived from [ZeroSub](https://github.com/kapybara-org/zerosub). See [LICENSE](LICENSE).
