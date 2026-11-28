---
name: remote-browser-control
description: Control the desktop's existing signed-in Chrome from another machine through tools.dtcdev.click, using shared DTC device login and an outbound desktop daemon.
---

Resolve the repository root as `../..` from this skill directory. Run commands
there or supply an absolute `bin/cli.js` path. The desktop keeps Chrome and the
extension; the controlling machine runs Node.js 22+ and this CLI client. Run `npm link` to install the `browser` alias, or substitute `node /absolute/repo/path/bin/cli.js`.

## Phone approval grant first

Remote browser access is granted per request on Alexey's phone, never always-on.
Check with `node bin/cli.js remote health desktop` (exit 1 when the desktop is offline or no
grant is active). To request phone approval:

```sh
python3 ~/.local/share/phone-cloud-gate/install_aws_gate.py request \
  --requester "<session-name>" \
  --resource browser \
  --scope desktop \
  --reason "<why browser access is needed>" \
  --ttl 1800 \
  --wait
```

`Remote browser access refused (HTTP 403)` means no active phone grant: request approval on Alexey's phone,
do not retry in a loop and never use another browser. HTTP 503 offline errors raise a server
alert already. Details: `docs/service.md`.

## Authenticate a controlling machine

```sh
node bin/cli.js auth login --device desktop
node bin/cli.js auth status
node bin/cli.js remote check desktop
browser --remote desktop --session task connect orin
browser --session task open https://example.com
browser --session task snapshot
```

The CLI prints a verification URL and code. Open that URL in the trusted browser,
sign in through the shared DTC Google/Cognito login, verify the request label and
role, then approve only the code for the login you started. Each machine gets its
own private, revocable credential. Do not copy credentials between machines.
Before browser access, independently pair public certificates using
`docs/remote-security.md`. Device login alone cannot grant browser access.
Never learn initial certificate pins from the gateway or transfer private keys.
`--server` chooses another HTTPS gateway; `--name` chooses the saved remote alias.

`--remote NAME` loads the HTTPS endpoint and controller credential-file location
from `~/.agent-browser/remotes.json`. It authenticates every request and disables
local bridge autostart. Never fall back to a local browser, another profile, an
unauthenticated endpoint or SSH when remote access fails.

## Desktop daemon

The desktop authorizes its separate publication credential once:

```sh
node bin/cli.js auth login --daemon --device desktop
node bin/cli.js daemon
```

Keep `daemon` running under the desktop's logged-in user; it reconnects over
outbound WSS. No SSH tunnel or persistent process on the controlling machine is
needed. The installed Windows task is **Agent Browser Daemon**. The desktop must
be awake, signed in and running Chrome. A daemon credential can publish only its
named device; a controller can access only devices owned by the same signed-in
identity. Controller access lasts 15 minutes and auto-renews with a device-key-
bound 30-day grant. Daemon credentials and local pairing grants last 30 days.
Renew using device login and explicit local pairing, and revoke
from https://tools.dtcdev.click/browser or `auth logout` (`--daemon` for that role).

If offline, inspect the desktop task and gateway `dtc-tools.service` logs and
repair the failing side. Never display credential contents. The gateway runs on
the existing Frankfurt VM; deployment and the shared auth boundary for future
tool adapters are documented in `deploy/tools/README.md`. Independently pinned
inner mutual TLS protects browser data from the relay. Chrome profiles and
cookies stay on the desktop.

## Browser selection and actions

Use `browser --remote desktop --session task connect orin` to pin a named session, or `--remote desktop --browser orin` on each advanced command. Main requires a separate explicit local
grant and credential; never use it as an automatic fallback. Explicit selection fails rather than
switching profiles. One daemon carries all desktop profiles; never copy the
extension or profile directories, edit ports or start a daemon per profile.
Simple commands use the same authenticated, granted route:

```sh
browser --remote desktop --session task connect orin
browser --session task open https://example.com
browser --session task click e3
browser --session task fill e8 "query"
browser --session task snapshot --json
browser --session task doctor
```

Use references returned by the latest snapshot. Background-only rule: never bring Chrome to the foreground, activate a tab, or steal OS focus (`tabs.create` defaults to `active: false` in an unfocused agent window; never pass `--real`/activation or `Page.bringToFront`/`Target.activateTarget`). Allowed commands: `connect`, `doctor`, `open`, `snapshot`, `click`, `fill`, `tabs.list`, `tabs.create`, `tabs.navigate`, `tabs.close`, `windows.list`, `windows.background`, `windows.restore`, `page.snapshot`, `page.click`, `page.hover`, `page.mouse`, `page.type`, `page.key`, `page.scroll`, `page.screenshot`, `page.upload`, `downloads.*`, `dialogs.handle`, `groups.*`. `open` creates a fresh background tab; actions return a new snapshot after a bounded settle wait. `fill` replaces field contents. Short-reference clicks are synthetic; background CDP input uses focus emulation without tab activation. Each fresh snapshot or navigation invalidates old references, and replaced or removed elements are rejected as stale. Refresh the snapshot rather than guessing a replacement selector.

Session files privately store only browser ID, remote alias, and tab ID, with no page content, references, cookies, or credentials. Once saved, the session retains its remote route; a failed remote call never falls back locally. Changing explicit profile/remote invalidates the old tab. `doctor` is read-only. `connect` checks code versions but remote policy blocks extension reload: perform an indicated extension update on the desktop. Restarting an outdated bridge/daemon is explicit and must wait for current work to finish. Neither command changes access grants or resumes Pause.

After an action, the simple CLI follows one newly opened tab or authentication popup directly opened by the session tab. It never switches to a pre-existing or unrelated popup. Multiple new popups require advanced `tabs.list` inspection and tab-ID commands. If the action was performed but the new snapshot failed, inspect with `snapshot` before repeating it.

For advanced tab-ID operations, use `browsers`, then `tabs.list`, then `page.snapshot` before interacting. Inspect
the page before retrying a timed-out consequential action; it may have executed.
The visible agent cursor and click pulse follow real CDP pointer input.

After a sign-in click, refresh `tabs.list`: it lists all windows in the selected
profile, including authentication popups. Use `windowType`, `windowId` and
`openerTabId` to find the popup, then inspect and control its own tab ID.
`windowFocused` helps identify which window is visible. Popup windows remain
ungrouped in their original window; `groups.release` still detaches control.
This does not grant access to another profile.

```sh
node bin/cli.js --remote desktop --browser orin click TAB_ID SELECTOR
node bin/cli.js --remote desktop --browser orin hover TAB_ID X Y
node bin/cli.js --remote desktop --browser orin screenshot TAB_ID --output shot.png
node bin/cli.js --remote desktop --browser orin upload TAB_ID 'input[type=file]' ./report.pdf
node bin/cli.js --remote desktop --browser orin download URL
node bin/cli.js --remote desktop --browser orin downloads wait DOWNLOAD_ID
node bin/cli.js --remote desktop --browser orin downloads save DOWNLOAD_ID --output ./report.pdf
node bin/cli.js --remote desktop --browser orin extension
```

Uploads stream files from the controlling machine and stage them on the desktop
(up to 64 MiB each); submission is a separate authorized page action.
Only staged uploads are allowed remotely: never pass arbitrary desktop paths.
Staging has a 512 MiB/128-file quota and 24-hour retention. Raw CDP, teaching,
recording and extension reload are blocked remotely; page evaluation requires
an explicit script grant. General Orin interaction remains enabled.
Download metadata's absolute `filename` belongs to the desktop; `downloads save` writes a
new file on the controlling machine. Existing outputs are not overwritten.
Screenshots save on the controlling machine. See README for all methods.

Existing logins permit real account actions; stay within the user's task.
Use Pause in the extension to stop access to that profile. Do not export cookies
or disturb unrelated tabs to establish access.
