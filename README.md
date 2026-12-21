# firewatcher-bot

A Discord bot that verifies members by having them log in through **EVE Online SSO**. It supports
alts: each Discord member can link any number of characters, one of which is their **main**.
The main sets their server nickname, and their roles come from their characters' corp and alliance.

## How it works

1. When a member joins, the bot DMs them a **Verify with EVE Online** button (members who already
   linked a character just get their roles back). Clicking it, the `/post-verify` panel, or running
   `/verify` gives them a private "Log in with EVE Online" button.
2. They log in on `login.eveonline.com` and pick a character.
3. EVE redirects to the bot's `/callback`. The bot checks the signed token from CCP, so the
   character is proven, not typed in, then looks up its corp and alliance through ESI.
4. The bot gives roles and sets the nickname from the main, for example `[CORP] Main Name`, and
   DMs the member to confirm the link (skipped if they have DMs from server members turned off).
5. Every `SYNC_MINUTES` minutes, the bot re-checks every character's corp and alliance in one bulk
   ESI call and updates roles. This handles people who leave the corp, and it resets nicknames
   that someone changed by hand.

Verifying stores no refresh tokens. Each `/verify` login is used once, to prove identity, and then
discarded. The only tokens the bot keeps are [director logins](#director-logins) that directors add on
purpose, encrypted.

## Servers and roles

The bot can serve several Discord servers. Members link characters once, and each server applies
its own role rules. Put the servers in a JSON file and point `GUILDS_FILE` at it in `.env`.
Start from [guilds.example.json](guilds.example.json):

```json
{
  "guilds": {
    "111111111111111111": {
      "name": "Main corp server",
      "verifiedRoleId": "222222222222222222",
      "corpRoles": [
        { "name": "Our corp", "roleId": "333333333333333333", "corporations": [98000001] }
      ],
      "allianceRoles": [
        { "name": "Friendly alliance", "allianceId": 99000002, "roleId": "101010101010101010" }
      ],
      "amarrMilitiaRoleId": "444444444444444444",
      "caldariRoleId": "555555555555555555"
    }
  }
}
```

| Field (per server) | Given to |
|---|---|
| `verifiedRoleId` | Anyone with at least one linked character |
| `corpRoles` | One role per rule: `{ name, roleId, corporations: [...], alliances: [...] }`. Members with a character in any listed corp or alliance |
| `allianceRoles` | Shorthand for one role per alliance: `{ name, allianceId, roleId }`. Several alliances can share a role, and one alliance can have several roles (e.g. its own role plus a friendlies role). People in unlisted alliances get none |
| `amarrMilitiaRoleId` | Members with a character whose corp is enlisted with the **Amarr or Caldari** militia |
| `gallenteMilitiaRoleId` | Members with a character whose corp is enlisted with the **Gallente or Minmatar** militia |
| `amarrRoleId`, `caldariRoleId`, `gallenteRoleId`, `minmatarRoleId` | Members with a character whose corp is enlisted with that one faction's militia |
| `guristasRoleId`, `angelRoleId` | Members with a character enlisted with the **Guristas Pirates** or **Angel Cartel** in pirate faction warfare |
| `corpMemberRoleId` + `allowedCorporations` / `allowedAlliances` | The original single corp member role. With both lists empty, every verified character qualifies |

Other per-server fields: `name` (a label for logs), `rolesFrom` (`"any"` or `"main"`, see
[How alts work](#how-alts-work)), `setNicknames` (`true`/`false`) and `nickFormat`
(placeholders `{name}` `{corp}` `{alliance}`; Discord truncates at 32 characters). Every role is optional.

`verifyChannelId` (optional): when a member with no linked character posts in this channel, the bot
replies with the verify button (at most once a minute per member), replacing its previous reply to
them. It needs View Channel, Send Messages, Embed Links and Read Message History there. The reply is
public, so it carries the button, not a login link; each click still gets a private link for whoever
clicked.

`verifyPanelChannels` (optional): a list of channels where the bot keeps the verify panel (the same
message as `/post-verify`) as the latest message. Once a channel has been quiet for 5 seconds, the
bot reposts the panel at the bottom and deletes the older copy. Panels are sent silently (like
`@silent`), so reposts don't send notifications. At startup it tidies each of these channels the
same way. It needs View Channel, Send Messages, Embed Links and Read Message History there.

- **Discord ids** (server and role ids) must be **in quotes**. They're too long for plain JSON
  numbers, which would round them.
- **EVE ids** (corps, alliances) are plain numbers. They're the number in the zKillboard or EVE Who URL.
- `name` fields are labels for you. The bot doesn't match on them.

The bot checks the whole file and lists every mistake at once: invalid JSON, unknown or misspelled
fields, unquoted or malformed ids, and the same alliance listed twice for one role. At startup, a bad
file stops the bot, so check it after editing with `npm run check-config`.
The file is **reloaded on every sync**, so after editing it, run `/resync` (or wait for the next
sync) instead of restarting. If an edit has a mistake, the bot logs it and keeps using the last good
settings. Adding or removing a server needs a restart.

Several rules can point at the same Discord role. A member gets it if any of them match. Roles are
removed when a member no longer qualifies. The bot syncs everyone at startup, so new settings reach
existing members right away.

Militia roles are separate from the corp roles, so a member can hold both, and allied FW pilots
outside your corp get a militia role too. Militia membership comes from the character's public
`faction_id` in ESI, so pilots who enlist on their own inside a player corp count. If the character
has none, the corp's `faction_id` is used (enlisted corps and NPC militia corps like 24th Imperial
Crusade or Federal Defense Union, or the pirate ones for Guristas and Angel Cartel). No extra EVE
permissions are needed.

**Single server without a file:** leave `GUILDS_FILE` empty and set `GUILD_ID`, `VERIFIED_ROLE_ID`
and the other role variables in `.env` instead (see [.env.example](.env.example)). `allianceRoles`
and `corpRoles` need the file.

## Commands

| Command | Who | What |
|---|---|---|
| `/verify` | everyone | Link a character. Run it again for each alt. |
| `/characters` | everyone | List your linked characters (★ = main) |
| `/setmain <character>` | everyone | Choose which character sets your nickname |
| `/unlink <character>` | everyone | Remove a character. If it was your main, your oldest alt becomes main. |
| `/whois @member` | Manage Roles | All characters linked to a member |
| `/whochar <name>` | Manage Roles | Which member owns a character |
| `/resync` | Manage Roles | Force a full refresh now |
| `/post-verify` | Manage Roles | Post a "Verify with EVE Online" button in the current channel. Each click gives that member their own private login link, the same as `/verify`. The bot needs View Channel, Send Messages and Embed Links there. |
| `/manage-roles` | Panel root and admin | Open the [role manager panel](#role-manager-panel) (only on `MANAGER_GUILD_ID`) |
| `/timer add <system> <structure> <when> [notes]` | Sov ops | Add a timer to the [board](#sov-alerts-and-timers). `when` is time left (`1d 4h 30m`) or EVE time (`18:30`, `2026-12-10 18:30`). |
| `/timer list`, `/timer remove <id>` | Sov ops | List timers, or remove one by its board number |
| `/sov status` | Sov ops | Systems held, lowest ADM, campaigns against you and the next timers |
| `/sov structures` | Sov ops | Corp structures seen through [director logins](#director-logins), least fuel first, with any running timer |
| `/esi add` | Directors | Save a [director login](#director-logins) for one of your linked characters |
| `/esi list`, `/esi remove <character>` | Directors | Your saved director logins (server managers see and can remove everyone's on the server) |
| `/doctrines` | Members | A private sign-in link to the [doctrine pages](#doctrines) |
| `/mining top [period]` | Corp members | The [mining leaderboard](#mining-leaderboard-and-moon-chunks) by ISK: this month (default), last month or all time |
| `/mining moons` | Corp members | Moon chunks on their way, and any director login that can't read mining data |
| `/apply` | everyone | Apply for one of the server's [application roles](#role-applications) |
| `/applications list [status] [member]` | Reviewers | Recent applications for the roles you review (default: pending), with links to their review messages |
| `/applications post-panel` | Manage Server | Post an "Apply for a role" panel in the current channel |
| `/fleet create <name> <when> [type] [doctrine] [formup] [comms] [notes] [fc] [ping]` | FCs | Schedule a fleet in the [fleet calendar](#fleet-calendar) |
| `/fleet edit <id> ...`, `/fleet cancel <id> [reason]` | FCs, or the fleet's FC | Change or cancel a scheduled fleet. Pilots who RSVP'd going or maybe are told. |
| `/fleet list` | everyone | Upcoming fleets |

## Sov alerts and timers

Add a `sov` block to a server in `guilds.json` to watch your alliance's sovereignty. It uses public
ESI data only, so no director logins are needed:

```json
"sov": {
  "allianceIds": [99014522],
  "alertChannelId": "111111111111111111",
  "timerChannelId": "222222222222222222",
  "pingRoleId": "333333333333333333",
  "opsRoleIds": ["444444444444444444"],
  "admWarnBelow": 2
}
```

| Field | What |
|---|---|
| `allianceIds` | Alliances whose sov to watch (EVE ids) |
| `alertChannelId` | Where alerts go |
| `timerChannelId` (optional) | Where the timer board and timer pings go. Defaults to the alert channel. |
| `pingRoleId` (optional) | Mentioned on campaigns, lost systems and timer pings. The role must be mentionable, or the bot needs Mention @everyone. |
| `opsRoleIds` (optional) | Who can use `/timer` and `/sov`. Members with Manage Server always can. |
| `directorRoleIds` (optional) | Who can add a [director login](#director-logins) with `/esi add`. Defaults to `opsRoleIds`. |
| `admWarnBelow` (optional) | Warn when a system's ADM falls below this. Default 2; 0 turns it off. |

What it does:

- **Campaigns** (checked every minute): when one of your sov structures is contested, it posts an
  alert with a ping and adds a timer for when the command nodes spawn. It posts again when the fight
  is over.
- **Sov structures** (every 2 minutes): it reports systems gained, systems lost (with a ping), and
  systems whose ADM falls below `admWarnBelow`.
- **Timer board**: one message in the timer channel listing upcoming timers, edited in place and
  pinned if the bot has Pin Messages. Timers stay on it for an hour after they end. Each timer gets
  a ping 60 minutes, 15 minutes and 0 minutes before it ends.

The bot needs View Channel, Send Messages, Embed Links and Read Message History in both channels.
All times are EVE time (UTC); Discord also shows each timer in the reader's own time.

Changes to the block apply on the next sync. `/timer` and `/sov` are registered at startup, so
**restart the bot after adding a `sov` block to a server for the first time.** Deploy the code
before adding the block, since older code rejects the unknown field.

With [director logins](#director-logins) saved, the bot also posts, to the same alert channel:

- **Structure notifications** (each login read every 10 minutes; several logins in one corp take
  turns, so news arrives sooner): structures and skyhooks under attack (with shield, armor and hull),
  shields or armor lost, destroyed, low power, out of reagents, entosis on your sov structures,
  mercenary dens and customs offices attacked or reinforced. Reinforcements become timers on the board.
  Each corp notification is reported once even when several directors receive it. Notifications
  older than 6 hours (a new login's backlog, or the bot was down) still make timers, but aren't
  announced. Sov hub reinforcements aren't repeated here, since the campaign alerts cover them.
- **Structure fuel** (every 30 minutes, from the corp's structure list): one warning each at 7, 3 and
  1 days of fuel left, with a ping at the last one. Refuelling resets the warnings.
- **Reinforcement timers** from the structure list, for any the notifications missed. When both report
  the same timer, it appears on the board once.

`/sov structures` lists every structure seen this way, and says which logins can't read structures
(the character needs Station Manager in game).

### Director logins

Some sov data isn't public: structure notifications (under attack, reinforced, low fuel, skyhooks),
each structure's fuel and timers, and the corp's mining records. A director can give the bot a login for
one of their characters with `/esi add`. It asks for three scopes:

| Scope | Gives | In-game role needed |
|---|---|---|
| `esi-characters.read_notifications.v1` | The character's notifications | Director or Station Manager, to receive structure notifications |
| `esi-corporations.read_structures.v1` | The corp's structures, fuel and timers | Station Manager |
| `esi-industry.read_corporation_mining.v1` | The corp's refinery mining ledger, and its moon extractions | Accountant (ledger), Station Manager (extractions) |

To turn this on:

1. In your EVE application at developers.eveonline.com, enable all three scopes (keep `publicData`).
   Do this **before** deploying a version that asks for a new scope: EVE refuses a login that asks for
   a scope the application doesn't have, so `/esi add` would fail for everyone.
2. Put a `TOKEN_KEY` in `.env`: 32 random bytes in base64, made with
   `node -e "console.log(crypto.randomBytes(32).toString('base64'))"`. Keep it only in `.env`. Without it,
   `/esi` isn't registered.
3. Optionally list who may add logins in the server's `sov` block as `directorRoleIds`. Empty means
   the `opsRoleIds`. Members with Manage Server always can.
4. Restart the bot so `/esi` is registered.

How the logins are kept:

- The character must already be linked to the same Discord account with `/verify`, and from the same
  EVE account.
- Refresh tokens are encrypted with AES-256-GCM using `TOKEN_KEY`, so a copy of the database alone
  is useless. Losing the key only means directors run `/esi add` again.
- Each new refresh token EVE hands back is saved. The bot checks every login twice a day. One that EVE
  refuses is marked as stopped and its owner gets a DM.
- A login is deleted with `/esi remove`, when its character is unlinked, or when the character moves to
  another Discord account or EVE account.
- Each login remembers the scopes it was saved with, and each feature only uses logins that have its
  scope. A login saved before a scope was added keeps working for everything else; run `/esi add` again
  with that character to add the new one. `/mining moons` lists logins that need this.

## Mining leaderboard and moon chunks

Add a `mining` block to a server in `guilds.json` to rank miners by the ISK value of what they mined at
your corps' refineries, post the results each month, and alert when moon chunks arrive. It reads the corp
mining observers through [director logins](#director-logins), so each listed corp needs a working login
with the mining scope, from a character with **Accountant** (the ledger) and **Station Manager** (moon
extractions) in game.

```json
"mining": {
  "corporationIds": [98817602],
  "channelId": "111111111111111111",
  "moonChannelId": "222222222222222222",
  "pingRoleId": "333333333333333333",
  "monthlyResults": true,
  "top": 10
}
```

| Field | What |
|---|---|
| `corporationIds` | Corps whose refineries to read (EVE ids) |
| `channelId` | Where the monthly results go |
| `moonChannelId` (optional) | Where moon chunk alerts go. Defaults to `channelId`. |
| `pingRoleId` (optional) | Mentioned on moon chunk alerts |
| `monthlyResults` (optional) | Post last month's top miners on the 1st. Default `true`. |
| `top` (optional) | How many miners the leaderboard shows, 3 to 25. Default 10. |

What it does:

- **Ledger** (every hour, ESI's cache time): every refinery's mining record, one row per character, ore
  and day. ESI keeps 30 days, so the bot keeps its own copy, for about 13 months. Rows are deduped on
  refinery, character, ore and day; a day that's still going has its total updated.
- **Value**: each ore is valued per unit at CCP's `adjusted_price` from `/markets/prices/` (moon ores at
  their own price), falling back to `average_price` for the few types without one. The adjusted price is
  smoothed over weeks of trades, so a single odd order can't move the board. A day's value is fixed once
  its total stops changing.
- **Leaderboard**: linked characters are added up per Discord member; characters nobody linked are listed
  by name. Only members with a linked character in one of the listed corps (and server managers) can run
  `/mining`.
- **Monthly results**: posted to `channelId` 12 hours into the new month (EVE time), so late mining on
  the last day is in, and only after a fresh ledger read. The first month after setup is skipped, since
  it's only partly recorded.
- **Moon chunks** (extractions read every 30 minutes): a ping an hour before a chunk arrives, and another
  when it's in, with when it breaks up on its own. Refinery names come from the corp structure list.

`/esi add` only exists on servers with a `sov` block, but a login works for every server that lists its
corp. `/mining` is registered at startup and needs `TOKEN_KEY`, so **restart the bot after adding a
`mining` block for the first time.** Deploy the code before adding the block, since older code rejects
the unknown field. The bot needs View Channel, Send Messages and Embed Links in both channels.

## Role applications

Members can apply for roles that don't come from their corp or alliance, such as FC, Logi or Capital
pilot. Add an `applications` block to a server in `guilds.json`:

```json
"applications": {
  "reviewChannelId": "123456789012345678",
  "cooldownDays": 7,
  "roles": [
    {
      "roleId": "234567890123456789",
      "label": "FC",
      "description": "Lead alliance fleets",
      "questions": [
        "Why do you want to FC?",
        "What fleets have you run before?",
        { "label": "Timezone", "long": false, "placeholder": "e.g. EUTZ" }
      ],
      "reviewerRoleIds": ["345678901234567890"],
      "requirements": { "verified": true, "minCharacters": 1, "alliances": [99014522] }
    },
    {
      "roleId": "456789012345678901",
      "label": "Logi",
      "questions": ["Which logi ships can you fly, and with which links?"],
      "reviewerRoleIds": ["345678901234567890"]
    }
  ]
}
```

| Field | What |
|---|---|
| `reviewChannelId` | Where applications are posted for review |
| `cooldownDays` (optional) | Days a member must wait after a denial before applying for that role again. Default 7, 0 for none. |
| `roles[].roleId` | The Discord role to give. Can't be the verified, corp, alliance or militia roles, which the sync manages itself. |
| `roles[].label` | Name shown in the picker and on the form (up to 38 characters) |
| `roles[].description` (optional) | Shown under the label in the picker and on the panel |
| `roles[].questions` | 1 to 5 questions for the form. Each is text, or `{ "label", "placeholder", "long", "required" }`. Questions are multi-line and required unless `long` or `required` is `false`. Labels can be up to 45 characters. |
| `roles[].reviewerRoleIds` (optional) | Who can approve or deny. Members with Manage Server always can. |
| `roles[].requirements` (optional) | `verified` (has a linked character), `minCharacters`, and `corporations` / `alliances` (at least one linked character in one of them; this also requires being verified) |

How it works:

1. A member runs `/apply`, or clicks **Apply** on the panel from `/applications post-panel`, and picks a
   role from a private menu. The panel opens a fresh menu each time, so it never shows roles that were
   removed from the settings.
2. If they meet the requirements, don't already have the role, have no application for it waiting, and
   aren't in a cooldown, a form with the role's questions opens.
3. The answers and the member's linked characters are posted in the review channel with **Approve** and
   **Deny** buttons. Only the role's reviewers (or Manage Server) can press them, never the applicant,
   and only the first decision counts.
4. **Approve** gives the role and DMs the member. **Deny** asks for a reason and DMs it. The review
   message shows the decision and who made it.

Roles given this way are **never taken away by the role sync**, even after a `/resync`. The sync only
removes the verified, corp, alliance, militia and role manager panel roles. Config validation keeps an
application role from being one of the first four. A panel entry can still point at any role, so the bot
remembers each approval as a grant and the sync leaves granted roles alone. To take one away, remove the
role from the member in Discord. The grant ends at the next sync, and the member can apply again.

The bot needs Manage Roles, with its own role above the application roles, plus View Channel, Send
Messages and Embed Links in the review channel. `/apply` and `/applications` are registered at startup,
so **restart the bot after adding an `applications` block to a server for the first time.** Changes to the
roles and questions apply on the next sync. Re-post the panel after changing the roles, so its list stays
current.

## Fleet calendar

Add a `fleets` block to a server in `guilds.json` to let FCs schedule fleets:

```json
"fleets": {
  "channelId": "111111111111111111",
  "pingRoleId": "222222222222222222",
  "fcRoleIds": ["333333333333333333"]
}
```

| Field | What |
|---|---|
| `channelId` | Where fleet posts, reminders and the upcoming fleets board go |
| `pingRoleId` (optional) | Mentioned when a fleet is posted and when it forms up, unless the FC sets `ping` to false. The role must be mentionable, or the bot needs Mention @everyone. |
| `fcRoleIds` (optional) | Who can schedule fleets and change or cancel any fleet. Members with Manage Server always can. Whoever made a fleet, or is named as its FC, can change or cancel it too. |

What it does:

- **Fleet posts**: `/fleet create` posts the fleet with its form-up time (in EVE time and the reader's own
  time), FC, type, doctrine, location and comms, and Going / Maybe / Can't make it buttons. The post lists
  who answered. Clicking your current answer again takes it back. RSVPs close 2 hours after form-up.
- **Reminders**: 15 minutes before form-up, and again at form-up, the bot posts a reminder that mentions
  everyone who said Going or Maybe (up to 50). The form-up reminder also pings `pingRoleId`.
- **Changes**: `/fleet edit` updates the post. A new time resets the reminders and tells the pilots who
  RSVP'd. `/fleet cancel` marks the post cancelled, removes the buttons and tells them too.
- **Upcoming fleets board**: one message in the channel lists the next two weeks of fleets, with links to
  each post and how many are going. It's edited in place, and pinned if the bot has Pin Messages.

`when` takes EVE time (`18:30` is the next 18:30, or `2026-12-10 18:30`) or time from now (`2h 30m`).
Fleets and their RSVPs are deleted 90 days after form-up. The bot needs View Channel, Send Messages,
Embed Links and Read Message History in the channel. `/fleet` is registered at startup, so **restart the
bot after adding a `fleets` block for the first time**, and deploy the code before adding the block.

## Doctrines

Add a `doctrines` block to a server in `guilds.json` to put the alliance's doctrine fits on the website:

```json
"doctrines": {
  "viewerRoleIds": ["111111111111111111"],
  "editorRoleIds": ["222222222222222222", "333333333333333333"]
}
```

| Field | What |
|---|---|
| `viewerRoleIds` | Who can see the doctrines, for example the Member role. Required: fits tell hostiles what you fly, so the pages are never public. |
| `editorRoleIds` (optional) | Who can add, edit and remove doctrines and fits, for example the FC roles. Members with Manage Server always can. Editors can also see everything. |

Members run `/doctrines` in Discord and get a private, single-use link (valid 10 minutes) to
`/doctrines` on the bot's website (`PUBLIC_URL`, by default the host in `EVE_CALLBACK_URL`). It signs
them in for 7 days. Their roles are re-checked with Discord at least once a minute, so someone who
loses the Member role is signed out straight away. Without a sign-in, `/doctrines` only explains how
to get one.

- **`/doctrines`** lists every doctrine with its role in fleet, description and ships.
- **`/doctrines/<id>`** shows one doctrine's fits, DPS first, then logi, tackle and the rest. Each fit
  shows its ship and modules with their icons, the pilot notes, optional minimum skills, and the fit
  in EFT format with a **Copy EFT** button. In EVE, open the fitting window and use **Import from
  clipboard** to paste it.
- **Editing.** Editors see the forms on the same pages. Paste a fit in EFT format (in EVE: fitting
  window → Copy to clipboard; in Pyfa: Export → EFT). The bot checks every ship, module and charge
  name with ESI when the fit is saved, so typos are caught straight away, and remembers their type
  ids for the icons. Mutated (abyssal) modules aren't supported.

Changes to the block apply on the next sync. `/doctrines` is registered at startup, so **restart the
bot after adding a `doctrines` block to a server for the first time.** Deploy the code before adding
the block, since older code rejects the unknown field.

## Role manager panel

Server staff can manage the alliance and corp roles in a web panel instead of editing
`guilds.json`. Set `MANAGER_GUILD_ID` in `.env` to turn it on for one server (see
[.env.example](.env.example)), then run `/manage-roles` there. Staff get a private, single-use link
(valid 10 minutes) that signs them in for 12 hours. Anyone else is refused.

| | Root | Admin |
|---|---|---|
| View the list, recommendations and change log | ✓ | ✓ |
| Add alliances and corps, link or create their role | ✓ | ✓ |
| Edit notes, relink, rename/recolour/hoist/mentionable the linked role | ✓ | ✓ |
| Remove entries, delete their Discord role | ✓ | |

Access comes from the `MANAGER_ROOT_ROLE_ID` (Head Of IT) and `MANAGER_ADMIN_ROLE_ID` (Admins) roles and is re-checked with
Discord at least once a minute, so taking the role away locks someone out straight away.

- **Entries are role rules.** Each alliance or corp in the panel works like an `allianceRoles` or
  `corpRoles` rule: the bot gives its role to verified members with a character there. Changes reach
  members in a sync about 30 seconds later. Several entries can share a role, and an alliance can be
  listed more than once with different roles. Rules still in `guilds.json` keep working and are shown
  read-only in the panel.
- **Removing an entry** stops the bot handing out its role, but members who have it keep it. Tick
  "also delete the Discord role" to remove it from everyone (only allowed if nothing else uses it).
- **Recommendations** come from ESI's member list of each listed alliance (the same data DOTLAN shows,
  refreshed about hourly): corps that joined but aren't listed yet, with one-click "Add with new role"
  (in the alliance role's colour), and listed corps that left. Untick "Recommend new member corps" on
  friendly alliances you don't want per-corp roles for.
- **Member list order.** Discord groups the member list by each member's highest hoisted role. The
  panel lists the hoisted roles in order and lets root and admin move them up and down. Only the
  roles the panel may touch move, and they swap among the positions they already hold, so staff
  roles, the bot's role, roles with moderation permissions (kick, ban, timeout, manage nicknames)
  and non-hoisted roles keep their exact place.
- **Safety.** New roles have no permissions, and edits only change name, colour, hoist and
  mentionable. The panel won't link or change @everyone, the root and admin roles, bot-managed
  roles, roles with Administrator, Manage Server or Manage Roles, or roles at or above the bot's own.
  Every change carries an audit-log reason naming the staff member.

To move the existing rules for that server from `guilds.json` into the panel, run
`npm run import-roles` (shows what it would do) and then `npm run import-roles -- --apply`. Check the
panel, then delete that server's `corpRoles` and `allianceRoles` from `guilds.json`.

## How alts work

- **One character, one Discord account.** If someone tries to link a character that's already
  linked to another Discord account, the bot refuses.
- **Sold characters change hands automatically.** Each SSO login includes an *owner hash* that
  changes when a character is transferred to another EVE account. If a character comes back with
  a new owner hash, the new owner takes it over, and the old owner loses it (they get a new main
  if needed).
- **Role sources.** With `"rolesFrom": "any"`, a member qualifies if *any* of their characters is in
  an allowed corp or alliance. This covers the common "my main is in an NPC corp, my alt is in
  ours" case. With `"main"`, only the main counts. This applies to the corp, alliance
  and militia roles too: with `any`, someone with alts in both militias gets both roles. Use `/whois` to spot that.
- **Alts on another EVE account.** The SSO page remembers the last account used. To link an alt
  on a different account, log out on the SSO page first or use a private window.

## Terms and privacy

The bot serves a Terms of Service at `/terms` and a Privacy Policy at `/privacy` on the same address as
the EVE callback (e.g. `https://firewatcher-bot.yaa.sh/terms`). Put those URLs in the Discord developer
portal under **General Information**. Both show `CONTACT_EMAIL` as the contact. If you change what the
bot stores, update [src/legal.js](src/legal.js) to match.

## Setup

1. **Discord app:** create a bot at <https://discord.com/developers/applications> and copy the
   token. Under **Bot → Privileged Gateway Intents**, turn on **Server Members Intent** (the
   bot needs it to see members join; without it, login fails). Invite it with the `bot` and `applications.commands` scopes and the
   **Manage Roles** and **Manage Nicknames** permissions. In your server settings, drag the bot's
   role **above** the roles it hands out. It can't rename the server owner or anyone above it.
2. **EVE app:** create an application at <https://developers.eveonline.com/applications> with the
   `publicData` scope (plus the three [director login](#director-logins) scopes if you want `/esi`).
   Set its callback URL to your `EVE_CALLBACK_URL`.
3. **Config:** `cp .env.example .env` and `cp guilds.example.json guilds.json`, then fill
   both in. To get Discord ids, turn on
   Developer Mode in Discord, then right-click a server or role and choose **Copy ID**.
4. Run:

   ```bash
   npm install
   npm start
   ```

The callback server must be reachable from the member's browser. `localhost` works while you
test it yourself. For real use, see [deploy/README.md](deploy/README.md) to run it in an LXC
container (or any Debian/Ubuntu machine) behind a Cloudflare Tunnel.

Requires Node 22.13+ (it uses the built-in `node:sqlite`).
