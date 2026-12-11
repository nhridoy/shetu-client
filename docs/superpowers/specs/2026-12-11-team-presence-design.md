# Team presence — design

Date: 2026-12-11 · Size: project (server + client) · Status: approved by delegation (user: "pick and dive in")

## Intent

Gap analysis, Teams: "Presence (who is online/connected)". A teammate opening the team page sees
who has Shetu open right now and which shared hosts they have a session on, so two people don't
restart the same service or debug the same box without knowing. Builds on the live connection
(realtime sync design, 2026-11-17), which already knows which devices are connected.

## Decided (my calls, user delegated the choice)

- **Two facts per member:** online (any visible device has its live stream open) and the shared
  team-vault hosts that member is connected to right now.
- **Only shared hosts.** The app reports hosts in a team vault, never personal hosts, local shells,
  serial ports or quick connects. A report names the vault id and item id only; teammates' apps
  turn ids into names from vault data they already decrypt (as the audit log's Activity does). The
  server never sees a host name.
- **Memory only on the server.** No table, no column, no log line. A restart forgets everything;
  apps report again when they reconnect.
- **Per-device switch, on by default:** Settings → Security → "Show my activity to teammates".
  Off: the device reports itself hidden, so it never counts as online and reports no hosts. Per
  device, not per account, so no server storage is needed; turning it off on one laptop hides that
  laptop.
- **A device counts only after it reports.** Online = the device has an open live stream *and* has
  reported itself visible. So an older app (which never reports) and a hidden device never show,
  and there is no window where a hidden device flashes online before its report arrives.
- **Offline after a 30-second grace.** The live stream ends at every access-token expiry and the app
  reconnects within seconds; members must not flicker. A device's state (and hosts) is dropped 30 s
  after its last stream closes unless a stream reopens.
- **Notify, then pull** (same as sync):
  - a new live signal `presence` (no data) goes to the active members of every team the changed
    user is in, whenever that user's visible state changes (online/offline, host set);
  - the app re-fetches `GET /teams/:id/presence` for the team page it is showing, coalesced so a
    burst of signals costs one request.
- **Scoped by team:** `GET /teams/:id/presence` is for active members of that team; for each active
  member it returns `online` and only the hosts in that team's vaults.

## API

- `PUT /me/presence` `{ "visible": bool, "hosts": [{ "vault_id": uuid, "item_id": string }] }`
  for the calling device (device id from the token). Hosts are dropped unless the vault belongs to
  a team where the caller is an active member. At most 50 hosts, item ids at most 64 characters,
  otherwise 400. `visible: false` clears hosts. 204.
- `GET /teams/:id/presence` → `[{ "user_id": uuid, "online": bool, "hosts": [{vault_id, item_id}] }]`
  for every active member (403/404 as other team routes). Hosts are de-duplicated across devices.
- Live signal `presence`.

## Client

- Reporter (runs while signed in to a server):
  - computes the set of connected panes' host ids that sit in a team vault (looked up with
    `listRows("hosts", vaultId)` for every synced team vault of every team, not only the team the
    Teams page shows); sessions that connected as serial are left out (the protocol the session resolved,
    not the saved host's, which can be edited mid-session); the switch is checked again right
    before sending, so turning it off mid-report never sends hosts; if any team
    vault can't be read, nothing is sent (no partial list) and the report is retried;
  - waits for saved settings to load before the first report;
  - sends `PUT /me/presence` when the live stream connects, when that set changes, when the
    switch changes, and after each sync (a host may have moved into a team vault); debounced (1 s), skipped when nothing changed since the last successful send;
    repeated every 5 minutes regardless, in case the server lost it (restart, failed report);
  - an older server (404) stops it for the session; other 4xx are not retried; anything else
    retries with backoff (5 s doubling to 60 s), as well as on the next change or reconnect.
- Team page: a green dot on each online member's avatar; under the name, "Online" or "Connected to
  web-1, db-2" (names from local vault data; "a shared host" when the name isn't known). Offline
  members show nothing extra. Fetched on open, on each `presence` signal, when the member list changes and after each sync;
  any failed fetch (404 included) hides presence rather than show stale state. Two hosts with the
  same name are both listed.

## Goals / non-goals / anti-goals

- **Goals:** online dot, connected shared hosts, the switch, signals.
- **Non-goals:** last-seen times, "idle" states, presence outside the team page, per-host locks,
  presence across several server processes (same single-process limit as live sync).
- **Anti-goals:** the server storing or logging activity (presence reports are skipped in the
  access log); personal hosts or host names leaving the
  device; a hidden device ever appearing online; members flickering on token refresh.

## Known limits (accepted after review)

- A locked app keeps its last report until unlock; sessions keep running while locked.
- A presence change signals members of all the user's teams, so a member of another team learns
  that something changed (no data). An extra fetch is cheap.

## Left to the builder

Package layout on the server (presence state lives with the live hub, the team-member audience
with the teams package), debounce details, test seams for the grace timer.
