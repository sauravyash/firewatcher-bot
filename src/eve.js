import { createRemoteJWKSet, jwtVerify } from 'jose';

const AUTHORIZE_URL = 'https://login.eveonline.com/v2/oauth/authorize';
const TOKEN_URL = 'https://login.eveonline.com/v2/oauth/token';
const JWKS = createRemoteJWKSet(new URL('https://login.eveonline.com/oauth/jwks'));
const ISSUERS = ['login.eveonline.com', 'https://login.eveonline.com'];
const ESI = 'https://esi.evetech.net/latest';

/** EVE no longer accepts a refresh token: revoked by the player, expired, or the app lost its scopes. */
export class TokenRevokedError extends Error {}

export class EveClient {
  constructor({ clientId, clientSecret, callbackUrl, contactEmail }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.callbackUrl = callbackUrl;
    this.userAgent = `firewatcher-bot (${contactEmail})`;
    this.infoCache = new Map();
  }

  /** The EVE login page. publicData proves identity only; director logins ask for more (see vault.js). */
  authorizeUrl(state, scopes = ['publicData']) {
    const params = new URLSearchParams({
      response_type: 'code',
      redirect_uri: this.callbackUrl,
      client_id: this.clientId,
      scope: scopes.join(' '),
      state,
    });
    return `${AUTHORIZE_URL}?${params}`;
  }

  /** POSTs to the SSO token endpoint. A revoked or expired refresh token throws TokenRevokedError. */
  async tokenRequest(body) {
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': this.userAgent,
      },
      body: new URLSearchParams(body),
    });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 400 && /invalid_grant/.test(text)) throw new TokenRevokedError(`EVE refused the login: ${text}`);
      throw new Error(`EVE token request failed: ${res.status} ${text}`);
    }
    return res.json();
  }

  /** Checks CCP's signature on an access token and returns who it belongs to and what it allows. */
  async readAccessToken(accessToken) {
    const { payload } = await jwtVerify(accessToken, JWKS, { issuer: ISSUERS, audience: 'EVE Online' });
    if (![].concat(payload.aud).includes(this.clientId)) {
      throw new Error('EVE token was issued to a different application');
    }
    return {
      characterId: Number(payload.sub.split(':').pop()), // "CHARACTER:EVE:<id>"
      name: payload.name,
      // Changes when the character is transferred to another EVE account.
      ownerHash: payload.owner,
      // A single scope comes as a string, several as a list.
      scopes: [].concat(payload.scp ?? []),
      expiresAt: payload.exp,
    };
  }

  /** Exchanges an SSO code for a token and returns the verified character identity. The token is dropped. */
  async verifyLogin(code) {
    const { access_token: accessToken } = await this.tokenRequest({ grant_type: 'authorization_code', code });
    const { characterId, name, ownerHash } = await this.readAccessToken(accessToken);
    return { characterId, name, ownerHash };
  }

  /** Like verifyLogin, but keeps the tokens: for director logins, which the vault stores encrypted. */
  async exchangeCode(code) {
    const tokens = await this.tokenRequest({ grant_type: 'authorization_code', code });
    return { ...(await this.readAccessToken(tokens.access_token)), accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
  }

  /**
   * A fresh access token from a refresh token. EVE may hand back a new refresh token, which replaces the
   * old one, so callers must save refreshToken from the result.
   */
  async refresh(refreshToken) {
    const tokens = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    return {
      ...(await this.readAccessToken(tokens.access_token)),
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? refreshToken,
    };
  }

  /** An ESI call returning the raw response. Pass `token` (an access token) for endpoints that need a login. */
  async esiResponse(path, { token, ...init } = {}) {
    const auth = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch(`${ESI}${path}`, {
      ...init,
      headers: { 'User-Agent': this.userAgent, 'Content-Type': 'application/json', ...auth, ...init.headers },
    });
    if (!res.ok) {
      const err = new Error(`ESI ${path} failed: ${res.status} ${await res.text()}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  /** An ESI call. Pass `token` (an access token) for endpoints that need a login. */
  async esi(path, options) {
    return (await this.esiResponse(path, options)).json();
  }

  /** Every page of a paged ESI list (ESI says how many in the X-Pages header). */
  async esiPaged(path, options) {
    const res = await this.esiResponse(path, options);
    const rows = await res.json();
    const pages = Number(res.headers.get('x-pages') ?? 1);
    for (let page = 2; page <= pages; page++) {
      rows.push(...(await this.esi(`${path}${path.includes('?') ? '&' : '?'}page=${page}`, options)));
    }
    return rows;
  }

  /** Bulk corp/alliance lookup with no auth needed. Returns Map<characterId, {corporationId, allianceId}>. */
  async affiliations(characterIds) {
    const result = new Map();
    for (let i = 0; i < characterIds.length; i += 1000) {
      const rows = await this.esi('/characters/affiliation/', {
        method: 'POST',
        body: JSON.stringify(characterIds.slice(i, i + 1000)),
      });
      for (const row of rows) {
        result.set(row.character_id, { corporationId: row.corporation_id, allianceId: row.alliance_id ?? null });
      }
    }
    return result;
  }

  /** Public character/corp/alliance info, cached until clearCache(). kind is "characters", "corporations" or "alliances". */
  async info(kind, id) {
    const key = `${kind}:${id}`;
    if (!this.infoCache.has(key)) this.infoCache.set(key, await this.esi(`/${kind}/${id}/`));
    return this.infoCache.get(key);
  }

  /** Corps can rename or change ticker, and pilots and corps enlist or leave militia, so the periodic sync refetches. */
  clearCache() {
    this.infoCache.clear();
  }

  /** Exact name → id. kind is "alliances", "corporations" or "systems". Null if there's no such name. */
  async idForName(kind, name) {
    try {
      const found = await this.esi('/universe/ids/', { method: 'POST', body: JSON.stringify([name]) });
      return found[kind]?.[0]?.id ?? null;
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** The ids of every corp currently in an alliance. ESI refreshes this about hourly. */
  async allianceCorporations(allianceId) {
    return this.esi(`/alliances/${allianceId}/corporations/`);
  }

  /** Sov campaigns (entosis fights) across New Eden, including upcoming ones. ESI caches this 5 seconds. */
  async sovCampaigns() {
    return this.esi('/sovereignty/campaigns/');
  }

  /** Every sov structure in New Eden, with its owner, ADM and vulnerability window. ESI caches this 2 minutes. */
  async sovStructures() {
    return this.esi('/sovereignty/structures/');
  }

  /**
   * Names for ids of any kind (systems, item types, alliances...). Names never change for systems and
   * types, so they're cached for good, outside clearCache. Returns Map<id, name>; unknown ids are left out.
   */
  async names(ids) {
    this.nameCache ??= new Map();
    const missing = [...new Set(ids)].filter((id) => id && !this.nameCache.has(id));
    for (let i = 0; i < missing.length; i += 1000) {
      const rows = await this.esi('/universe/names/', { method: 'POST', body: JSON.stringify(missing.slice(i, i + 1000)) });
      for (const row of rows) this.nameCache.set(row.id, row.name);
    }
    return new Map(ids.filter((id) => this.nameCache.has(id)).map((id) => [id, this.nameCache.get(id)]));
  }

  /**
   * Item type ids for exact type names (ships, modules, charges...), the reverse of names(). Cached for good
   * like names(). Returns Map<lowercased name, id>; names ESI doesn't know are left out.
   */
  async typeIds(names) {
    this.typeIdCache ??= new Map();
    const missing = [...new Set(names.map((n) => n.toLowerCase()))].filter((n) => n && !this.typeIdCache.has(n));
    // ESI takes at most 500 names per call.
    for (let i = 0; i < missing.length; i += 500) {
      let found;
      try {
        found = await this.esi('/universe/ids/', { method: 'POST', body: JSON.stringify(missing.slice(i, i + 500)) });
      } catch (err) {
        if (err.status === 404) continue; // none of them matched
        throw err;
      }
      for (const row of found.inventory_types ?? []) this.typeIdCache.set(row.name.toLowerCase(), row.id);
    }
    const result = new Map();
    for (const name of names) {
      const id = this.typeIdCache.get(name.toLowerCase());
      if (id) result.set(name.toLowerCase(), id);
    }
    return result;
  }

  async ticker(kind, id) {
    return id ? (await this.info(kind, id)).ticker : '';
  }

  /**
   * The faction warfare faction a character is fighting for, or null. Pilots can enlist on their own,
   * even in a player corp that isn't enlisted, so the character's public faction_id comes first.
   * The corp's faction_id (enlisted corps and NPC militia corps) is the fallback.
   * ESI answers 404 for a deleted character. It fights for no one, and mustn't stop its owner's sync.
   */
  async militiaFaction(character) {
    let own;
    try {
      own = (await this.info('characters', character.character_id)).faction_id;
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
    if (own) return own;
    return character.corporation_id ? ((await this.info('corporations', character.corporation_id)).faction_id ?? null) : null;
  }
}
