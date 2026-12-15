# herdr-app SSH Manager

A small SSH host manager mod for the Herdr desktop app, in the spirit of Termix: keep a list of devices and open an SSH session to any of them in a new tab or split.

![SSH Manager](docs/screenshot.png)

## Features

- Host list with search; ↑↓ to select, Enter or click to connect in a new tab
- **Split**: open the session beside the current pane
- Add / edit / delete hosts: name, host/IP, port, user, identity file, extra ssh options (e.g. `-J bastion`)
- Hosts from `~/.ssh/config` are listed automatically (read-only; wildcards skipped, `Include` not followed)
- **Groups**: give hosts a group (Office, Lab, VPS…) to list them under collapsible headers with an online count; ssh-config hosts can be grouped too (stored in `hosts.json`, `~/.ssh/config` is untouched)
- Reachability dot per host (TCP check on the ssh port); hosts behind ProxyJump/ProxyCommand show grey
- Passwords are never stored: ssh asks in the terminal (use keys or ssh-agent to skip it)
- If ssh itself fails (exit 255) the pane stays open so the error can be read

Saved hosts live in `~/.config/herdr-ssh/hosts.json` (mode 600).

## Using it from another device

The manager follows the machine of the shown space: it reads that machine's `hosts.json` and `~/.ssh/config`, checks reachability from there, and opens sessions in a space on that machine. Sessions then run in that machine's herdr-core and show on every Herdr window connected to it.

1. On the other device, add the machine that holds your hosts (Settings → Machines, or `hc machine add`).
2. Install this mod there too (see Install).
3. Open a space on that machine and open SSH Manager; the header says `on <machine>`. Other machines can be picked in the header.

## Install

```sh
git clone git@github.com:fmarzuki/herdr-app-ssh-manager.git ~/.config/herdr-app/mods/ssh-manager
herdr-app check ~/.config/herdr-app/mods/ssh-manager
```

Open it from the command palette: **SSH Manager** (dialog) or **SSH Manager (tab)**.

## Shortcut

`keys.json` binds **Ctrl+Shift+S** to open (and close) the dialog. Herdr does not load a mod's `keys.json` on its own: merge its `global` entry into `~/.config/herdr-app/keys.json` (keys are reloaded live):

```json
"ctrl-shift-s": "mod.open:ssh-manager"
```

If `ctrl-shift-s` is already bound there, pick another free key instead of replacing it.
