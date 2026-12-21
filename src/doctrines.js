import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';

const SESSION_SECONDS = 7 * 24 * 60 * 60;
const ACCESS_CACHE_MS = 60_000; // how long a member's roles are trusted before asking Discord again
const COOKIE = 'doctrines';
const UNKNOWN_MEMBER = 10007;
const MAX_BODY = 64 * 1024;
const ephemeral = { flags: MessageFlags.Ephemeral };

// Suggested fit roles, also the order fits are listed in. Editors can type any other role.
const FIT_ROLES = ['DPS', 'Logi', 'Tackle', 'EWAR', 'Support', 'Booster', 'Scout', 'FC'];

const LIMITS = { name: 80, fleetRole: 60, description: 2000, role: 30, eft: 10_000, notes: 2000, minSkills: 4000 };

export const doctrinesCommand = new SlashCommandBuilder()
  .setName('doctrines')
  .setDescription("Open the alliance's doctrine fits")
  .setContexts(InteractionContextType.Guild)
  .toJSON();

/** Bad input the page shows as-is, next to the form it came from. */
export class FormError extends Error {}

// --- EFT parsing ---

// EFT lists slot groups in this order, each separated by a blank line. Only T3 cruisers have subsystems.
const SLOT_LABELS = ['Low slots', 'Mid slots', 'High slots', 'Rigs', 'Subsystems'];

/**
 * Reads a fit in EFT format, the text EVE's fitting window and Pyfa copy to the clipboard:
 *
 *   [Ferox, Mainline Ferox]
 *   Damage Control II
 *   (blank line between low, mid, high slots and rigs)
 *   425mm Railgun II, Caldari Navy Antimatter Charge L
 *   Hammerhead II x5
 *
 * Returns { ship, name, sections: [{ label, items: [{ name, charge, quantity, offline } | { empty: true }] }] }.
 * Groups that carry quantities ("x5") are drones and cargo; they're merged into one section at the end.
 */
export function parseEft(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim());
  const start = lines.findIndex(Boolean);
  if (start === -1) throw new FormError('Paste a fit in EFT format.');
  const header = lines[start].match(/^\[([^,\]]+),([^\]]*)\]$/);
  if (!header) {
    throw new FormError(
      "The first line must look like [Ship, Fit name]. In EVE, open the fit and use \"Copy to clipboard\"; in Pyfa, use Export → EFT.",
    );
  }
  const ship = header[1].trim();
  const name = header[2].trim() || ship;

  const groups = [];
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (!line) {
      current = null;
      continue;
    }
    if (!current) groups.push((current = []));
    current.push(parseLine(line));
  }

  const sections = [];
  const stacked = [];
  let slot = 0;
  for (const items of groups) {
    if (items.some((i) => i.quantity != null)) stacked.push(...items.filter((i) => !i.empty));
    else sections.push({ label: SLOT_LABELS[slot++] ?? 'Modules', items });
  }
  if (stacked.length) sections.push({ label: 'Drones and cargo', items: stacked });
  if (!sections.some((s) => s.items.some((i) => !i.empty))) throw new FormError('That fit has no modules.');
  return { ship, name, sections };
}

function parseLine(line) {
  if (/^\[empty .+ slot\]$/i.test(line)) return { empty: true };
  // Pyfa marks mutated (abyssal) modules with [1], [2]... and lists their rolls in an extra block.
  if (line.startsWith('[') || /\[\d+\]$/.test(line)) {
    throw new FormError(`Mutated (abyssal) modules aren't supported: "${line}". Use the base module instead.`);
  }
  let rest = line;
  const offline = /\s*\/offline$/i.test(rest);
  if (offline) rest = rest.replace(/\s*\/offline$/i, '');
  let quantity = null;
  const stack = rest.match(/^(.*\S)\s+x(\d+)$/);
  if (stack) {
    rest = stack[1];
    quantity = Number(stack[2]);
  }
  const [name, charge] = rest.split(',').map((s) => s.trim());
  if (!name) throw new FormError(`Couldn't read the line "${line}".`);
  return { name, charge: charge || null, quantity, offline };
}

/** Every type name in a parsed fit (ship, modules, charges, drones, cargo), once each. */
export function fitTypeNames(fit) {
  const names = new Map([[fit.ship.toLowerCase(), fit.ship]]);
  for (const section of fit.sections) {
    for (const item of section.items) {
      if (item.empty) continue;
      names.set(item.name.toLowerCase(), item.name);
      if (item.charge) names.set(item.charge.toLowerCase(), item.charge);
    }
  }
  return [...names.values()];
}

/** Fits sorted by role (DPS first, then logi, tackle...; other roles after), then ship. */
export function sortFits(fits) {
  const rank = (role) => {
    const i = FIT_ROLES.findIndex((r) => r.toLowerCase() === role.toLowerCase());
    return i === -1 ? FIT_ROLES.length : i;
  };
  return [...fits].sort((a, b) => rank(a.role) - rank(b.role) || a.ship_name.localeCompare(b.ship_name) || a.id - b.id);
}

// --- The library: /doctrines in Discord and the pages under /doctrines ---

/**
 * Doctrines and their fits, shown on the website to members of a server with a "doctrines" block. Members
 * sign in with a single-use link from /doctrines in Discord (the same way /manage-roles opens the role
 * manager), and the site keeps checking they still have one of the viewer roles. Editors manage the
 * doctrines on the same pages.
 */
export class DoctrineLibrary {
  constructor({ client, store, eve, verifier, config }) {
    this.client = client;
    this.store = store;
    this.eve = eve;
    this.verifier = verifier;
    this.publicUrl = config.publicUrl;
    this.secure = this.publicUrl.startsWith('https:');
    this.sessionKey = createHmac('sha256', 'firewatcher-doctrines').update(config.discordToken).digest();
    this.access = new Map(); // "guildId:discordId" → { level, name, at }
  }

  /** The server's doctrines block from guilds.json, re-read on every sync, or null. */
  settings(guildId) {
    return this.verifier.guilds.get(guildId)?.doctrines ?? null;
  }

  // --- Who may use it ---

  /** 'editor', 'viewer' or null, from the member's current roles. Cached for about a minute. */
  async accessFor(guildId, discordId, { fresh = false } = {}) {
    const settings = this.settings(guildId);
    if (!settings) return { level: null, name: discordId };
    const key = `${guildId}:${discordId}`;
    const cached = this.access.get(key);
    if (!fresh && cached && Date.now() - cached.at < ACCESS_CACHE_MS) return cached;
    let member = null;
    try {
      const guild = await this.client.guilds.fetch(guildId);
      // force: the bot has no member update events, so its cached copy of someone's roles can be stale.
      member = await guild.members.fetch({ user: discordId, force: true });
    } catch (err) {
      if (err.code !== UNKNOWN_MEMBER) throw err;
    }
    const hasAny = (ids) => Boolean(member) && [...ids].some((id) => member.roles.cache.has(id));
    const editor = hasAny(settings.editorRoleIds) || Boolean(member?.permissions.has(PermissionFlagsBits.ManageGuild));
    const level = editor ? 'editor' : hasAny(settings.viewerRoleIds) ? 'viewer' : null;
    const result = { level, name: member?.displayName ?? discordId, at: Date.now() };
    this.access.set(key, result);
    return result;
  }

  // --- /doctrines ---

  async handleCommand(interaction) {
    if (!this.settings(interaction.guildId)) {
      return interaction.reply({ ...ephemeral, content: "Doctrines aren't set up on this server." });
    }
    await interaction.deferReply(ephemeral);
    const { level } = await this.accessFor(interaction.guildId, interaction.user.id, { fresh: true });
    if (!level) return interaction.editReply('The doctrines are only for alliance members.');

    const token = randomBytes(24).toString('base64url');
    this.store.addPanelLink(token, interaction.guildId, interaction.user.id, 'doctrines');
    const button = new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel('Open doctrines')
      .setURL(`${this.publicUrl}/doctrines/login?t=${token}`);
    return interaction.editReply({
      content:
        "Here's your link to the doctrines. It works once, expires in 10 minutes and keeps you signed in for 7 days. " +
        "Don't share it: the fits are for members only.",
      components: [new ActionRowBuilder().addComponents(button)],
    });
  }

  // --- Sessions: a signed cookie, no server-side state ---

  sign(value) {
    return createHmac('sha256', this.sessionKey).update(value).digest('base64url');
  }

  sessionCookie(guildId, discordId) {
    const value = `${guildId}.${discordId}.${Math.floor(Date.now() / 1000) + SESSION_SECONDS}`;
    const attrs = [`Max-Age=${SESSION_SECONDS}`, 'Path=/doctrines', 'HttpOnly', 'SameSite=Lax', this.secure && 'Secure'];
    return [`${COOKIE}=${value}.${this.sign(value)}`, ...attrs.filter(Boolean)].join('; ');
  }

  clearCookie() {
    return `${COOKIE}=; Max-Age=0; Path=/doctrines; HttpOnly; SameSite=Lax${this.secure ? '; Secure' : ''}`;
  }

  /** { guildId, discordId, value } from a valid, unexpired session cookie, or null. */
  session(req) {
    const cookie = (req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`));
    const [guildId, discordId, expires, signature] = (cookie?.slice(COOKIE.length + 1) ?? '').split('.');
    if (!guildId || !discordId || !expires || !signature) return null;
    const value = `${guildId}.${discordId}.${expires}`;
    if (!safeEqual(signature, this.sign(value))) return null;
    if (Number(expires) < Date.now() / 1000) return null;
    return { guildId, discordId, value };
  }

  /** A per-session form token. SameSite=Lax already stops cross-site posts; this covers older browsers. */
  csrf(session) {
    return this.sign(`csrf.${session.value}`);
  }

  // --- HTTP ---

  /** Handles everything under /doctrines. HEAD is answered like GET (Node drops the body). */
  async handle(req, res, url) {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const path = url.pathname.replace(/\/+$/, '') || '/doctrines';
    try {
      if (path === '/doctrines/login' && method === 'GET') return await this.login(res, url);

      const session = this.session(req);
      const access = session ? await this.accessFor(session.guildId, session.discordId) : null;
      if (!access?.level) {
        const headers = session ? { 'Set-Cookie': this.clearCookie() } : {};
        if (session) return notice(res, 403, 'You no longer have a member role on the server, so you were signed out.', headers);
        // The bare address answers 200, so link checkers and bookmarks land on the sign-in explanation.
        const status = path === '/doctrines' ? 200 : 401;
        return notice(res, status, 'The doctrines are for alliance members. Run /doctrines in Discord to get your sign-in link.');
      }
      const viewer = {
        guildId: session.guildId,
        id: session.discordId,
        name: access.name,
        editor: access.level === 'editor',
        csrf: this.csrf(session),
        server: this.client.guilds.cache.get(session.guildId)?.name ?? 'Alliance',
      };

      if (method === 'GET') return this.show(res, path, viewer);
      if (method !== 'POST') return notice(res, 405, 'Not allowed.', { Allow: 'GET, HEAD, POST' });
      const form = await readForm(req);
      if (!safeEqual(form.get('_csrf') ?? '', viewer.csrf)) {
        return notice(res, 403, 'This form has expired. Go back, reload the page and try again.');
      }
      if (path === '/doctrines/logout') {
        return notice(res, 200, 'You are signed out.', { 'Set-Cookie': this.clearCookie() });
      }
      if (!viewer.editor) return notice(res, 403, 'Only doctrine editors can change doctrines.');
      return await this.change(res, path, form, viewer);
    } catch (err) {
      if (err instanceof FormError) return notice(res, 400, err.message);
      console.error('Doctrines request failed:', err);
      return notice(res, 500, 'Something went wrong. Please try again.');
    }
  }

  async login(res, url) {
    const link = this.store.popPanelLink(url.searchParams.get('t') ?? '', 'doctrines');
    if (!link) return notice(res, 400, 'This link has expired or was already used. Run /doctrines in Discord again.');
    const { level } = await this.accessFor(link.guildId, link.discordId, { fresh: true });
    if (!level) return notice(res, 403, 'The doctrines are only for alliance members.');
    res.writeHead(303, {
      Location: '/doctrines',
      'Set-Cookie': this.sessionCookie(link.guildId, link.discordId),
      'Cache-Control': 'no-store',
    });
    res.end();
  }

  show(res, path, viewer, flash = null) {
    if (path === '/doctrines') return html(res, flash ? 400 : 200, this.listPage(viewer, flash));
    const match = path.match(/^\/doctrines\/(\d+)$/);
    const doctrine = match && this.store.doctrine(viewer.guildId, Number(match[1]));
    if (!doctrine) return notice(res, 404, "That doctrine doesn't exist. It may have been removed.");
    return html(res, flash ? 400 : 200, this.doctrinePage(viewer, doctrine, flash));
  }

  /** Form posts. Each redirects back to a page on success, or shows the form again with the error. */
  async change(res, path, form, viewer) {
    const actor = { id: viewer.id, name: viewer.name };
    const redirect = (to) => {
      res.writeHead(303, { Location: to, 'Cache-Control': 'no-store' });
      res.end();
    };
    const m = path.match(/^\/doctrines(?:\/(\d+))?(?:\/fits(?:\/(\d+))?)?(?:\/(edit|delete))?$/);
    if (!m) return notice(res, 404, 'Not found.');
    const [, doctrineId, fitId, action] = m;
    const onFits = path.includes('/fits');

    if (!doctrineId) {
      if (onFits || action) return notice(res, 404, 'Not found.');
      try {
        const id = this.store.addDoctrine(viewer.guildId, doctrineFields(form), actor);
        log(viewer, `added doctrine ${form.get('name')}`);
        return redirect(`/doctrines/${id}`);
      } catch (err) {
        if (!(err instanceof FormError)) throw err;
        return this.show(res, '/doctrines', viewer, { target: 'new-doctrine', error: err.message, form });
      }
    }

    const doctrine = this.store.doctrine(viewer.guildId, Number(doctrineId));
    if (!doctrine) return notice(res, 404, "That doctrine doesn't exist. It may have been removed.");
    const back = `/doctrines/${doctrine.id}`;
    const retry = (target, err) => {
      if (!(err instanceof FormError)) throw err;
      return this.show(res, back, viewer, { target, error: err.message, form });
    };

    if (!onFits && action === 'edit') {
      try {
        this.store.updateDoctrine(viewer.guildId, doctrine.id, doctrineFields(form), actor);
      } catch (err) {
        return retry('edit-doctrine', err);
      }
      log(viewer, `edited doctrine ${doctrine.name}`);
      return redirect(back);
    }
    if (!onFits && action === 'delete') {
      this.store.removeDoctrine(viewer.guildId, doctrine.id);
      log(viewer, `removed doctrine ${doctrine.name}`);
      return redirect('/doctrines');
    }
    if (onFits && !fitId && !action) {
      try {
        this.store.addDoctrineFit(doctrine.id, await this.fitFields(form), actor);
      } catch (err) {
        return retry('new-fit', err);
      }
      log(viewer, `added a fit to ${doctrine.name}`);
      return redirect(back);
    }
    if (onFits && fitId && action) {
      const fit = this.store.doctrineFit(doctrine.id, Number(fitId));
      if (!fit) return notice(res, 404, "That fit doesn't exist. It may have been removed.");
      if (action === 'delete') {
        this.store.removeDoctrineFit(doctrine.id, fit.id, actor);
        log(viewer, `removed fit ${fit.name} from ${doctrine.name}`);
        return redirect(back);
      }
      try {
        this.store.updateDoctrineFit(doctrine.id, fit.id, await this.fitFields(form), actor);
      } catch (err) {
        return retry(`edit-fit-${fit.id}`, err);
      }
      log(viewer, `edited fit ${fit.name} in ${doctrine.name}`);
      return redirect(`${back}#fit-${fit.id}`);
    }
    return notice(res, 404, 'Not found.');
  }

  /** A fit from the form, with every type name checked against ESI so typos are caught on save. */
  async fitFields(form) {
    const role = field(form, 'role', 'Role', { required: true });
    const eft = field(form, 'eft', 'The EFT fit', { required: true });
    const notes = field(form, 'notes', 'Notes');
    const minSkills = field(form, 'minSkills', 'Minimum skills');
    const fit = parseEft(eft);
    const names = fitTypeNames(fit);
    let ids;
    try {
      ids = await this.eve.typeIds(names);
    } catch (err) {
      console.error('Doctrines: could not look up type names:', err.message);
      throw new FormError("Couldn't reach EVE's API to check the item names. Try again in a minute.");
    }
    const unknown = names.filter((n) => !ids.has(n.toLowerCase()));
    if (unknown.length) {
      const more = unknown.length > 8 ? ` and ${unknown.length - 8} more` : '';
      throw new FormError(`EVE doesn't know these names: ${unknown.slice(0, 8).join(', ')}${more}. Check the spelling or copy the fit from EVE again.`);
    }
    return {
      name: fit.name.slice(0, 100),
      shipTypeId: ids.get(fit.ship.toLowerCase()),
      shipName: fit.ship,
      role,
      eft,
      typeIds: Object.fromEntries(ids),
      notes,
      minSkills,
    };
  }

  // --- Pages ---

  listPage(viewer, flash) {
    const doctrines = this.store.doctrines(viewer.guildId);
    const fits = this.store.doctrineFits({ guildId: viewer.guildId });
    const cards = doctrines.map((d) => {
      const own = sortFits(fits.filter((f) => f.doctrine_id === d.id));
      const ships = [...new Map(own.map((f) => [f.ship_type_id, f])).values()];
      return `<a class="card doctrine" href="/doctrines/${d.id}">
  <div class="title"><span class="name">${esc(d.name)}</span>${d.fleet_role ? ` <span class="chip">${esc(d.fleet_role)}</span>` : ''}</div>
  ${d.description ? `<p class="desc clamp">${esc(d.description)}</p>` : ''}
  <div class="ships">${ships.map((f) => icon(f.ship_type_id, f.ship_name, 32)).join('')}
    <span class="muted small">${own.length} fit${own.length === 1 ? '' : 's'}</span></div>
</a>`;
    });
    const empty = `<p class="muted">No doctrines yet.${viewer.editor ? ' Add the first one below.' : ''}</p>`;
    const editor = viewer.editor
      ? `<section><h2>New doctrine</h2>${this.doctrineForm(viewer, '/doctrines', null, flash?.target === 'new-doctrine' ? flash : null, 'Add doctrine')}</section>`
      : '';
    return shell(viewer, `${viewer.server} doctrines`, `
<h1>Doctrines</h1>
<div class="grid">${cards.join('') || empty}</div>
${editor}`);
  }

  doctrinePage(viewer, doctrine, flash) {
    const fits = sortFits(this.store.doctrineFits({ doctrineId: doctrine.id }));
    const base = `/doctrines/${doctrine.id}`;
    const flashFor = (target) => (flash?.target === target ? flash : null);
    const editTools = viewer.editor
      ? `<details class="tools"${flashFor('edit-doctrine') ? ' open' : ''}><summary>Edit doctrine</summary>
  ${this.doctrineForm(viewer, `${base}/edit`, doctrine, flashFor('edit-doctrine'), 'Save doctrine')}
  ${deleteForm(viewer, `${base}/delete`, `Delete ${doctrine.name} and all its fits?`, 'Delete doctrine')}
</details>`
      : '';
    const fitCards = fits.map((fit) => this.fitCard(viewer, base, fit, flashFor(`edit-fit-${fit.id}`)));
    const addFit = viewer.editor
      ? `<section><h2>Add a fit</h2>${this.fitForm(viewer, `${base}/fits`, null, flashFor('new-fit'), 'Add fit')}</section>`
      : '';
    return shell(viewer, `${doctrine.name} · ${viewer.server} doctrines`, `
<p class="crumbs"><a href="/doctrines">← All doctrines</a></p>
<h1>${esc(doctrine.name)}${doctrine.fleet_role ? ` <span class="chip">${esc(doctrine.fleet_role)}</span>` : ''}</h1>
${doctrine.description ? `<p class="desc">${esc(doctrine.description)}</p>` : ''}
<p class="muted small">Updated ${day(doctrine.updated_at)} by ${esc(doctrine.updated_by_name)}</p>
${editTools}
${fitCards.join('') || '<p class="muted">No fits yet.</p>'}
${addFit}`);
  }

  fitCard(viewer, base, fit, flash) {
    const typeIds = JSON.parse(fit.type_ids);
    const idOf = (name) => typeIds[name.toLowerCase()];
    let sections = [];
    try {
      sections = parseEft(fit.eft).sections;
    } catch {
      // Saved fits always parsed when they were saved; show the raw text if that ever changes.
    }
    const item = (i) => {
      if (i.empty) return '<li class="empty">Empty slot</li>';
      const charge = i.charge ? `<span class="charge">${icon(idOf(i.charge), i.charge, 20)}${esc(i.charge)}</span>` : '';
      const qty = i.quantity != null ? `<span class="qty">×${i.quantity}</span>` : '';
      const off = i.offline ? ' <span class="tag">offline</span>' : '';
      return `<li>${icon(idOf(i.name), i.name, 32)}<span class="mod">${qty}${esc(i.name)}${off}${charge}</span></li>`;
    };
    const slots = sections.map((s) => `<div class="slots"><h4>${esc(s.label)}</h4><ul>${s.items.map(item).join('')}</ul></div>`);
    const tools = viewer.editor
      ? `<details class="tools"${flash ? ' open' : ''}><summary>Edit fit</summary>
  ${this.fitForm(viewer, `${base}/fits/${fit.id}/edit`, fit, flash, 'Save fit')}
  ${deleteForm(viewer, `${base}/fits/${fit.id}/delete`, `Delete the fit ${fit.name}?`, 'Delete fit')}
</details>`
      : '';
    return `<section class="fit" id="fit-${fit.id}">
  <div class="fit-head">${icon(fit.ship_type_id, fit.ship_name, 64)}
    <div><h2>${esc(fit.name)}</h2><div class="muted">${esc(fit.ship_name)} <span class="chip role">${esc(fit.role)}</span></div></div>
  </div>
  ${fit.notes ? `<p class="desc">${esc(fit.notes)}</p>` : ''}
  <div class="layout">${slots.join('')}</div>
  ${fit.min_skills ? `<details><summary>Minimum skills</summary><p class="desc">${esc(fit.min_skills)}</p></details>` : ''}
  <div class="eft"><div class="eft-bar"><span class="muted small">EFT: paste into EVE's fitting window (Import from clipboard)</span>
    <button type="button" data-copy="eft-${fit.id}">Copy EFT</button></div>
    <pre id="eft-${fit.id}">${esc(fit.eft)}</pre></div>
  ${tools}
</section>`;
  }

  doctrineForm(viewer, action, doctrine, flash, submit) {
    const value = (key, column) => esc(flash ? (flash.form.get(key) ?? '') : (doctrine?.[column] ?? ''));
    return `<form method="post" action="${action}" class="form">
  ${flash ? `<p class="error">${esc(flash.error)}</p>` : ''}
  <input type="hidden" name="_csrf" value="${viewer.csrf}">
  <label class="field">Name <input name="name" required maxlength="${LIMITS.name}" value="${value('name', 'name')}"></label>
  <label class="field">Role in fleet <input name="fleetRole" maxlength="${LIMITS.fleetRole}" placeholder="e.g. Mainline brawl, Kiting, Home defense" value="${value('fleetRole', 'fleet_role')}"></label>
  <label class="field">Description <textarea name="description" maxlength="${LIMITS.description}" rows="3">${value('description', 'description')}</textarea></label>
  <div><button class="primary">${submit}</button></div>
</form>`;
  }

  fitForm(viewer, action, fit, flash, submit) {
    const value = (key, column) => esc(flash ? (flash.form.get(key) ?? '') : (fit?.[column] ?? ''));
    const id = fit ? `roles-${fit.id}` : 'roles-new';
    return `<form method="post" action="${action}" class="form">
  ${flash ? `<p class="error">${esc(flash.error)}</p>` : ''}
  <input type="hidden" name="_csrf" value="${viewer.csrf}">
  <label class="field">Role <input name="role" required maxlength="${LIMITS.role}" list="${id}" placeholder="DPS, Logi, Tackle..." value="${value('role', 'role')}"></label>
  <datalist id="${id}">${FIT_ROLES.map((r) => `<option value="${r}">`).join('')}</datalist>
  <label class="field">Fit in EFT format <span class="muted small">In EVE: fitting window → Save/Copy → Copy to clipboard. In Pyfa: Export → EFT.</span>
    <textarea name="eft" required maxlength="${LIMITS.eft}" rows="12" class="mono" spellcheck="false" placeholder="[Ferox, Mainline Ferox]&#10;Damage Control II&#10;...">${value('eft', 'eft')}</textarea></label>
  <label class="field">Notes <textarea name="notes" maxlength="${LIMITS.notes}" rows="2" placeholder="Overheat the hardeners, anchor on the FC...">${value('notes', 'notes')}</textarea></label>
  <label class="field">Minimum skills (optional) <textarea name="minSkills" maxlength="${LIMITS.minSkills}" rows="2">${value('minSkills', 'min_skills')}</textarea></label>
  <div><button class="primary">${submit}</button></div>
</form>`;
  }
}

// --- Helpers ---

function doctrineFields(form) {
  return {
    name: field(form, 'name', 'Name', { required: true }),
    fleetRole: field(form, 'fleetRole', 'Role in fleet'),
    description: field(form, 'description', 'Description'),
  };
}

/** A trimmed form value within its length limit. Browsers send textarea line breaks as \r\n. */
function field(form, key, label, { required = false } = {}) {
  const value = (form.get(key) ?? '').replace(/\r\n?/g, '\n').trim();
  if (required && !value) throw new FormError(`${label} is required.`);
  if (value.length > LIMITS[key]) throw new FormError(`${label} must be at most ${LIMITS[key]} characters.`);
  return value;
}

function log(viewer, what) {
  console.log(`Doctrines: ${viewer.name} (${viewer.id}) ${what}`);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readForm(req) {
  if (!(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
    throw new FormError('Expected a form.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new FormError('That form is too large.');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function icon(typeId, name, size) {
  if (!typeId) return `<span class="icon" style="width:${size}px;height:${size}px"></span>`;
  // The image server only has a few sizes; ask for the next one up and let the browser scale it down.
  const src = size > 32 ? 64 : 32;
  return `<img class="icon" src="https://images.evetech.net/types/${typeId}/icon?size=${src}" width="${size}" height="${size}" alt="" title="${esc(name)}" loading="lazy">`;
}

function day(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function deleteForm(viewer, action, confirm, label) {
  return `<form method="post" action="${action}" data-confirm="${esc(confirm)}" class="inline-form">
  <input type="hidden" name="_csrf" value="${viewer.csrf}"><button class="danger">${label}</button></form>`;
}

const STYLE = `
  :root { --bg: #1e1f22; --panel: #2b2d31; --raised: #313338; --line: #3f4147; --text: #dbdee1; --muted: #949ba4;
    --accent: #5865f2; --danger: #da373c; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; padding: 14px 16px; background: var(--panel); border-bottom: 1px solid var(--line); }
  header .brand { font-size: 17px; font-weight: 600; color: var(--text); text-decoration: none; }
  header .who { margin-left: auto; color: var(--muted); display: flex; gap: 8px; align-items: center; }
  main { max-width: 1100px; margin: 0 auto; padding: 16px; display: grid; gap: 16px; }
  h1 { font-size: 22px; margin: 0; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  h2 { font-size: 16px; margin: 0; } h4 { margin: 0 0 6px; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  a { color: #00a8fc; }
  .muted { color: var(--muted); } .small { font-size: 12px; } .crumbs { margin: 0; }
  section, .card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 14px; min-width: 0; }
  section > h2 { margin-bottom: 10px; }
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }
  .card.doctrine { color: var(--text); text-decoration: none; display: grid; gap: 8px; align-content: start; }
  .card.doctrine:hover { border-color: var(--accent); }
  .title { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .title .name { font-weight: 600; font-size: 16px; }
  .desc { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .ships { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; }
  .chip { display: inline-flex; padding: 1px 8px; border-radius: 10px; background: var(--raised); border: 1px solid var(--line); font-size: 12px; font-weight: 400; }
  .chip.role { color: #fff; background: var(--accent); border-color: var(--accent); }
  .tag { font-size: 11px; padding: 0 6px; border-radius: 3px; background: var(--danger); color: #fff; }
  .icon { border-radius: 4px; background: var(--bg); flex: none; display: inline-block; vertical-align: middle; }
  .fit { display: grid; gap: 12px; }
  .fit-head { display: flex; gap: 12px; align-items: center; } .fit-head h2 { font-size: 17px; }
  .layout { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
  .slots ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .slots li { display: flex; gap: 8px; align-items: center; min-height: 32px; }
  .slots li.empty { color: var(--muted); font-style: italic; padding-left: 40px; }
  .mod { display: flex; flex-wrap: wrap; gap: 0 6px; align-items: center; }
  .charge { display: inline-flex; gap: 4px; align-items: center; color: var(--muted); font-size: 12px; width: 100%; }
  .qty { color: var(--muted); }
  .eft { border: 1px solid var(--line); border-radius: 6px; background: var(--bg); }
  .eft-bar { display: flex; gap: 8px; align-items: center; justify-content: space-between; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  pre, .mono { font: 12px/1.5 ui-monospace, Consolas, monospace; }
  pre { margin: 0; padding: 10px; overflow-x: auto; max-height: 320px; }
  button { font: inherit; border-radius: 4px; padding: 6px 12px; background: var(--raised); color: var(--text); cursor: pointer; border: 1px solid var(--line); }
  button:hover { filter: brightness(1.15); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
  button.link { background: none; border: 0; padding: 2px 6px; color: #00a8fc; }
  input, textarea { font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--line); border-radius: 4px; padding: 6px 8px; width: 100%; }
  textarea { resize: vertical; } textarea.mono { font: 12px/1.5 ui-monospace, Consolas, monospace; }
  .form { display: grid; gap: 10px; } .field { display: grid; gap: 4px; }
  .inline-form { display: inline; } details.tools { border-top: 1px solid var(--line); padding-top: 10px; }
  details.tools > summary, details > summary { cursor: pointer; color: #00a8fc; }
  details.tools[open] > summary { margin-bottom: 10px; } details.tools .inline-form button { margin-top: 10px; }
  .error { color: #ff8a8d; margin: 0; }
  .notice { display: grid; place-items: center; min-height: 60vh; } .notice p { max-width: 32rem; font-size: 1.1rem; line-height: 1.5; }
`;

// Copy-to-clipboard and delete confirmations. Runs under a per-response nonce, so no inline handlers.
const SCRIPT = `
document.addEventListener('click', async (e) => {
  const button = e.target.closest('[data-copy]');
  if (!button) return;
  const pre = document.getElementById(button.dataset.copy);
  try {
    await navigator.clipboard.writeText(pre.textContent);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(pre);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('copy');
  }
  button.textContent = 'Copied';
  setTimeout(() => { button.textContent = 'Copy EFT'; }, 1500);
});
document.addEventListener('submit', (e) => {
  const message = e.target.dataset.confirm;
  if (message && !confirm(message)) e.preventDefault();
});
`;

/** A full page for a signed-in member. Returns { title, body } for html(). */
function shell(viewer, title, body) {
  const signOut = `<form method="post" action="/doctrines/logout" class="inline-form"><input type="hidden" name="_csrf" value="${viewer.csrf}"><button class="link">Sign out</button></form>`;
  return {
    title,
    body: `<header><a class="brand" href="/doctrines">${esc(viewer.server)} doctrines</a>
<span class="who">${esc(viewer.name)}${viewer.editor ? ' <span class="chip">editor</span>' : ''} ${signOut}</span></header>
<main>${body}</main>`,
  };
}

function html(res, status, { title, body }, headers = {}) {
  const nonce = randomBytes(16).toString('base64');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      `default-src 'none'; img-src https://images.evetech.net; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ` +
      "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    // Members-only pages: keep them out of search engines even if a link leaks.
    'X-Robots-Tag': 'noindex, nofollow',
    ...headers,
  });
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>${STYLE}</style></head>
<body>${body}
<script nonce="${nonce}">${SCRIPT}</script></body></html>`);
}

function notice(res, status, message, headers = {}) {
  return html(res, status, { title: 'Doctrines', body: `<main class="notice"><p>${esc(message)}</p></main>` }, headers);
}
