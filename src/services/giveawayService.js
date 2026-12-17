// Giveaway CRUD, winner draw, ending (double-ending guarded by a DB claim).
import { MessageFlags } from 'discord.js';
import { prisma } from '../database/prisma.js';
import { logger } from '../utils/logger.js';
import { withNonce } from '../utils/nonce.js';
import { getSettings } from './settingsService.js';
import { buildGiveawayEmbed, buildEndedEmbed, buildCancelledEmbed, buildButtonRow, buildResultContent, buildRerollContent } from '../utils/embeds.js';
import { checkEligibility, ticketWeight, resolveGiveawayEligibility } from '../utils/eligibility.js';
import { giveawayPrizes, prizesForWinner, assignPrizes, serializePrizes, normalizePrizeMode, inlinePrizes, bulletList } from '../utils/prizes.js';
import { serializeRoleArray, serializeBonusRoles } from '../utils/roles.js';
import { normalizeWinnerMode, isFirstClick } from '../utils/winnerMode.js';
import { generateGiveawayId } from '../utils/id.js';
import { memberProfile } from '../utils/profile.js';
import { activationTimes, startsLabel } from '../utils/schedule.js';
import { publishResult } from './resultPublisher.js';
import { issueCoupons, revokeCoupons, manualCodeForWinner } from './tebexService.js';
import { t } from '../utils/i18n.js';

export async function createGiveaway(data) {
  return prisma.giveaway.create({ data });
}

export async function getGiveaway(id, guildId) {
  return prisma.giveaway.findFirst({ where: { id, guildId } });
}

// Die drei Setter schreiben die Bedingungen EINES Giveaways. Was hier landet,
// gilt statt der serverweiten Einstellung — auch eine leere Liste, die heißt
// "für dieses Giveaway gilt keine". Zurück zur Server-Einstellung geht es nur
// über resetGiveawayEligibility.

/** Per-Giveaway Blacklist-Rollen setzen (Array -> JSON). */
export async function setGiveawayBlacklistRoles(id, roles) {
  return prisma.giveaway.update({ where: { id }, data: { blacklistRoles: JSON.stringify(roles) } });
}

/** Per-Giveaway Whitelist-Rollen setzen (Array -> JSON). */
export async function setGiveawayWhitelistRoles(id, roles) {
  return prisma.giveaway.update({ where: { id }, data: { whitelistRoles: JSON.stringify(roles) } });
}

/** Per-Giveaway Bonus-Lose setzen (Objekt RoleId->Anzahl -> JSON). */
export async function setGiveawayBonusRoles(id, bonus) {
  return prisma.giveaway.update({ where: { id }, data: { bonusRoles: JSON.stringify(bonus) } });
}

/**
 * Alle drei Bedingungen des Giveaways zurück auf die serverweite Einstellung.
 *
 * NULL statt leerer Liste: eine leere Liste wäre ein eigener Wert und würde die
 * Server-Einstellung genauso überschreiben, nur eben mit "nichts".
 */
export async function resetGiveawayEligibility(id) {
  return prisma.giveaway.update({
    where: { id },
    data: { blacklistRoles: null, whitelistRoles: null, bonusRoles: null },
  });
}

/** Running and scheduled giveaways (for /glist; the embed shows them apart). */
export async function listActive(guildId) {
  return prisma.giveaway.findMany({
    where: { guildId, status: { in: ['ACTIVE', 'SCHEDULED'] } },
    orderBy: { endAt: 'asc' },
  });
}

export async function countEntries(giveawayId) {
  return prisma.entry.count({ where: { giveawayId } });
}

/**
 * Gewinner mit ihrem Preis-Slot, in der Reihenfolge der Preise.
 * @returns {Promise<{userId: string, prizeIndex: number|null}[]>}
 */
export async function getWinners(giveawayId, { onlyActive = false } = {}) {
  return prisma.winner.findMany({
    where: { giveawayId, ...(onlyActive ? { rerolled: false } : {}) },
    select: { userId: true, prizeIndex: true },
    orderBy: [{ prizeIndex: 'asc' }, { pickedAt: 'asc' }],
  });
}

export async function getWinnerIds(giveawayId, { onlyActive = false } = {}) {
  const winners = await getWinners(giveawayId, { onlyActive });
  return winners.map((w) => w.userId);
}

/**
 * Toggles a participation.
 *
 * Read-then-write with an await in between, so two clicks from the same user
 * (double click, or two devices) run into each other. The unique constraint
 * keeps the data correct either way — what is at stake is whether the losing
 * click answers the user with an error.
 *
 * Same rule as `ensureRow` in settingsService: after a failed write the state
 * decides, not the error code. The collision arrives as P2002 for the insert
 * and as a code-less error carrying MySQL 1020 for the delete.
 *
 * `toggle: false` makes the entry final: a second click no longer withdraws it.
 * That is what FIRST_CLICK needs — somebody who already won the prize must not
 * be able to give it away again with a stray click.
 *
 * @returns {'added'|'removed'|'already'}
 */
export async function addOrRemoveEntry(giveawayId, userId, { toggle = true } = {}) {
  const where = { giveawayId_userId: { giveawayId, userId } };
  const existing = await prisma.entry.findUnique({ where });

  if (existing && !toggle) return 'already';

  if (existing) {
    // deleteMany, not delete: a concurrent delete makes delete fail, while
    // deleteMany simply reports count 0 — and the row is gone either way.
    await prisma.entry.deleteMany({ where: { giveawayId, userId } });
    return 'removed';
  }

  try {
    await prisma.entry.create({ data: { giveawayId, userId } });
  } catch (err) {
    const row = await prisma.entry.findUnique({ where });
    if (!row) throw err; // the write failed for some other reason
  }
  return 'added';
}

export async function cancelGiveaway(id, guildId) {
  return prisma.giveaway.update({
    where: { id },
    data: { status: 'CANCELLED', endedAt: new Date() },
  });
}

function shuffle(arr) {
  // Fisher-Yates
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Resolves a list of user IDs to guild members.
 *
 * One bulk fetch (a single REST call) with a per-user fallback. Anybody who has
 * left the guild is missing from the map — not an error but the normal case for
 * a giveaway running over several days. Without the GuildMembers intent there
 * is no cache that could answer this more cheaply.
 */
async function fetchMembers(guild, userIds) {
  let bulk = null;
  try {
    bulk = await guild.members.fetch({ user: userIds });
  } catch {
    bulk = null;
  }

  const members = new Map();
  for (const id of userIds) {
    let member = bulk?.get(id) ?? null;
    if (!member) {
      try {
        member = await guild.members.fetch(id);
      } catch {
        continue; // 10007 Unknown Member -> gone from the guild -> skip
      }
    }
    members.set(id, member);
  }
  return members;
}

/**
 * Hands the fetched GuildMember of every winner to the caller.
 *
 * The draw fetches each candidate anyway; this is how the winner's display name
 * and avatar get stored without a second round of REST calls. `members` is the
 * optional Map from the options of drawWinners/pickFirstEntries.
 */
function rememberMembers(target, winners, membersMap) {
  if (!(target instanceof Map)) return;
  for (const id of winners) {
    const member = membersMap.get(id);
    if (member) target.set(id, member);
  }
}

/** Winner rows for createMany: slot plus the profile captured at draw time. */
function winnerRows(giveawayId, winners, members) {
  return winners.map(({ userId, prizeIndex }) => ({
    giveawayId, userId, prizeIndex, ...memberProfile(members?.get(userId)),
  }));
}

/**
 * Zieht Gewinner. Prüft nachträglich Teilnahmebedingungen (Blacklist/Whitelist/
 * Account-Alter/Server-Zugehörigkeit), berücksichtigt Bonus-Lose (gewichtete
 * Ziehung) und überspringt Mitglieder, die nicht mehr in der Guild sind.
 * Kein GuildMembers-Intent nötig.
 *
 * `members` (optional Map) receives the GuildMember of every winner.
 * @returns {Promise<string[]>} userIds der Gewinner
 */
export async function drawWinners(giveaway, guild, settings, { exclude = [], members = null } = {}) {
  const entries = await prisma.entry.findMany({ where: { giveawayId: giveaway.id } });
  let pool = entries.map((e) => e.userId).filter((id) => !exclude.includes(id));
  if (pool.length === 0) return [];

  const membersMap = await fetchMembers(guild, pool);

  // Eigene Bedingungen des Giveaways gehen vor, sonst gelten die serverweiten.
  const effective = resolveGiveawayEligibility(settings, giveaway);

  // Gültige Teilnehmer mit Gewicht (1 + Bonus-Lose) sammeln.
  const tickets = []; // userId pro Los (gewichtet)
  for (const id of pool) {
    const member = membersMap.get(id);
    if (!member) continue;
    if (!checkEligibility(member, effective).ok) continue;
    const weight = ticketWeight(member, effective);
    for (let i = 0; i < weight; i++) tickets.push(id);
  }

  if (tickets.length === 0) return [];

  // Gewichtete Ziehung ohne Zurücklegen: Lose mischen, eindeutige Gewinner sammeln.
  shuffle(tickets);
  const winners = [];
  const seen = new Set();
  for (const id of tickets) {
    if (seen.has(id)) continue;
    seen.add(id);
    winners.push(id);
    if (winners.length >= giveaway.winnersCount) break;
  }
  rememberMembers(members, winners, membersMap);
  return winners;
}

/**
 * FIRST_CLICK: the first `winnersCount` valid entries, in click order.
 *
 * The counterpart to `drawWinners`, with the same second pass over the entry
 * conditions and the same handling of people who left — only without the random
 * part and without weighting. If somebody at the front drops out (blacklisted
 * in the meantime, gone from the server) the next one moves up, exactly as in
 * the draw, and that is why checking at the button alone is not enough.
 *
 * **Sorted by `joinedAt`, ties broken by `userId`.** The column is DATETIME(3),
 * so two clicks in the same millisecond are possible. The second key at least
 * makes the outcome deterministic instead of dependent on the row order of the
 * database: on equal timestamps the smaller user ID happens to win. A real
 * tie-break (an auto_increment per entry) would be worth its own column the day
 * somebody insists — for human clicks a millisecond already separates reliably.
 *
 * Members are fetched for the whole field, not just the front of it: how many
 * of the first clicks are valid is not known beforehand, and a bulk fetch is
 * one call either way.
 *
 * @returns {Promise<string[]>} winner userIds, in click order
 */
export async function pickFirstEntries(giveaway, guild, settings, { exclude = [], members = null } = {}) {
  const entries = await prisma.entry.findMany({
    where: { giveawayId: giveaway.id },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
    select: { userId: true },
  });
  const pool = entries.map((e) => e.userId).filter((id) => !exclude.includes(id));
  if (pool.length === 0) return [];

  const membersMap = await fetchMembers(guild, pool);
  const effective = resolveGiveawayEligibility(settings, giveaway);

  const winners = [];
  for (const id of pool) {
    const member = membersMap.get(id);
    if (!member) continue;
    if (!checkEligibility(member, effective).ok) continue;
    winners.push(id);
    if (winners.length >= giveaway.winnersCount) break;
  }
  rememberMembers(members, winners, membersMap);
  return winners;
}

/**
 * Determines the winners according to the giveaway's mode.
 *
 * One place for the distinction, so that ending, rerolling all and replacing a
 * single winner do not each have to remember it. Bonus entries exist only in
 * the RANDOM branch; in FIRST_CLICK the order alone decides.
 */
export async function selectWinners(giveaway, guild, settings, opts = {}) {
  return isFirstClick(giveaway)
    ? pickFirstEntries(giveaway, guild, settings, opts)
    : drawWinners(giveaway, guild, settings, opts);
}

/**
 * FIRST_CLICK: ends the giveaway as soon as there are enough entries.
 *
 * Called from the participate button **after** the user has been answered and
 * without `await`: `endGiveaway` draws, posts, sends DMs and issues coupons,
 * which takes seconds — the interaction has three. Same line as
 * `refreshActiveEmbeds` in `/gsettings`.
 *
 * Being the first to count enough entries does not grant the right to end the
 * giveaway; that is still decided by the atomic ACTIVE -> ENDED claim inside
 * `endGiveaway`. Ten people clicking at the same moment produce ten calls here,
 * nine of which come away with nothing. Who gets the prizes hangs on the order
 * of the entries alone, not on whose call arrived first.
 *
 * @returns {Promise<string[]|null>} like endGiveaway, or null when not due
 */
export async function endIfFirstClickComplete(client, giveaway) {
  if (!isFirstClick(giveaway)) return null;
  const count = await countEntries(giveaway.id);
  if (count < giveaway.winnersCount) return null;
  return endGiveaway(giveaway, client);
}

// ── Live-Update der Teilnehmerzahl im aktiven Embed (gedrosselt) ──────────────
// Pro Giveaway max. ~1 Edit / THROTTLE_MS; ein Trailing-Edit stellt sicher, dass
// der zuletzt gültige Stand abgebildet wird (Discord-Rate-Limits schonen).
const EMBED_THROTTLE_MS = 4000;
const embedThrottle = new Map(); // giveawayId -> { last: number, timer: NodeJS.Timeout|null }

async function refreshActiveEmbed(client, giveaway, settings) {
  try {
    if (!giveaway.messageId) return;
    const fresh = await prisma.giveaway.findUnique({ where: { id: giveaway.id } });
    if (!fresh || fresh.status !== 'ACTIVE') return; // beendete/abgebrochene nicht anfassen
    const channel = await client.channels.fetch(giveaway.channelId);
    const msg = await channel.messages.fetch(giveaway.messageId);
    const entryCount = await countEntries(giveaway.id);
    await msg.edit({
      embeds: [buildGiveawayEmbed(fresh, settings, { entryCount })],
      components: [buildButtonRow(fresh, settings, { disabled: false })],
    });
  } catch (err) {
    logger.warn(`refreshActiveEmbed(${giveaway.id}):`, err?.message ?? err);
  }
}

/** Plant ein gedrosseltes Embed-Update (fire-and-forget). */
export function scheduleEmbedRefresh(client, giveaway, settings) {
  const id = giveaway.id;
  const state = embedThrottle.get(id) ?? { last: 0, timer: null };
  embedThrottle.set(id, state);

  if (state.timer) return; // ein Trailing-Edit ist bereits eingeplant -> deckt neuesten Stand ab

  const sinceLast = Date.now() - state.last;
  const run = async () => {
    state.timer = null;
    state.last = Date.now();
    await refreshActiveEmbed(client, giveaway, settings);
  };

  if (sinceLast >= EMBED_THROTTLE_MS) {
    run(); // Leading-Edit sofort
  } else {
    state.timer = setTimeout(run, EMBED_THROTTLE_MS - sinceLast); // Trailing-Edit
  }
}

/** Link zur Giveaway-Nachricht (oder null). */
function messageLink(giveaway) {
  if (!giveaway.messageId) return null;
  return `https://discord.com/channels/${giveaway.guildId}/${giveaway.channelId}/${giveaway.messageId}`;
}

/**
 * Schickt jedem Gewinner eine DM (Preis + optionaler Claim-Hinweis + Link).
 * Fehler werden ignoriert.
 *
 * `winners` sind Objekte { userId, prizeIndex }: im INDIVIDUAL-Modus bekommt
 * jeder einen anderen Preis genannt, der Preisteil kann also nicht wie der Rest
 * einmal vorab gebaut werden.
 *
 * `coupons` ist eine Map userId -> { code, expiresAt }. Der Code ist pro
 * Gewinner verschieden und darf deshalb NICHT in den gemeinsamen Textteil.
 */
export async function dmWinners(client, giveaway, settings, winners, { resultUrl = null, coupons = null } = {}) {
  if (!winners?.length) return;
  const g = giveaway.guildId;
  const guildName = client.guilds.cache.get(g)?.name ?? '';
  const link = messageLink(giveaway);
  const prizes = giveawayPrizes(giveaway);

  // Alles, was für alle Gewinner gleich ist.
  let tail = '';
  if (settings.claimMessage) tail += `\n${settings.claimMessage}`;
  if (link) tail += `\n${t(g, 'dm.winner_link', { link })}`;
  if (resultUrl) tail += `\n${t(g, 'result.link', { url: resultUrl })}`;

  for (const { userId, prizeIndex } of winners) {
    const own = prizesForWinner(prizes, giveaway.prizeMode, prizeIndex);
    // Ohne Preisangabe bleibt es beim bisherigen Verhalten: der Titel steht für den Preis.
    let content = own.length > 1
      ? t(g, 'dm.winner_multi', { prizes: bulletList(own), guild: guildName })
      : t(g, 'dm.winner', { prize: own[0] ?? giveaway.title, guild: guildName });
    content += tail;

    // Eigener Store und fremder Shop schließen sich NICHT aus: bei einem
    // gemeinsamen Giveaway gibt es aus beiden etwas zu gewinnen. Wer beides
    // konfiguriert hat, bekommt beides, jeweils als eigener Block.
    const coupon = coupons?.get(userId);
    if (coupon) {
      content += `\n\n${t(g, 'dm.coupon', { code: coupon.code, percent: giveaway.couponPercent })}`;
      content += coupon.expiresAt
        ? `\n${t(g, 'dm.coupon_expires', { date: new Date(coupon.expiresAt).toLocaleDateString('en-CA') })}`
        : `\n${t(g, 'dm.coupon_forever')}`;
      if (settings.tebexStoreUrl) content += `\n${t(g, 'dm.coupon_store', { url: settings.tebexStoreUrl })}`;
    }

    // Fest eingetragener Code aus dem Shop eines Partners.
    const manual = manualCodeForWinner(giveaway, prizeIndex);
    if (manual) {
      content += `\n\n${t(g, 'dm.coupon_manual', { code: manual })}`;
      // Der Hinweis ist Freitext des Veranstalters (meist: wo der Code gilt) und
      // wird wie claimMessage unübersetzt übernommen.
      if (giveaway.couponManualNote) content += `\n${giveaway.couponManualNote}`;
    }

    try {
      const user = await client.users.fetch(userId);
      await user.send(withNonce({ content, flags: MessageFlags.SuppressEmbeds }));
    } catch {
      // DMs deaktiviert / blockiert -> überspringen
    }
  }
}

/** Original-Nachricht editieren (Button disabled, Ended-Embed) + Ergebnis posten. */
async function finalizeMessages(client, giveaway, settings, winners, { resultUrl = null, coupons = null } = {}) {
  const entryCount = await countEntries(giveaway.id);
  let channel = null;
  try {
    channel = await client.channels.fetch(giveaway.channelId);
  } catch {
    channel = null;
  }
  if (!channel) return;

  // Original-Embed aktualisieren (gelöschte Nachricht abfangen).
  if (giveaway.messageId) {
    try {
      const msg = await channel.messages.fetch(giveaway.messageId);
      await msg.edit({
        embeds: [buildEndedEmbed(giveaway, settings, { winners, entryCount })],
        components: [buildButtonRow(giveaway, settings, { disabled: true })],
      });
    } catch (err) {
      logger.warn(`finalizeMessages: konnte Original-Nachricht ${giveaway.messageId} nicht editieren:`, err?.message ?? err);
    }
  }

  // Ergebnis-Nachricht posten (mit optionalem Link zur öffentlichen Ergebnis-Seite).
  try {
    let content = buildResultContent(giveaway, winners, entryCount);
    if (resultUrl) content += `\n${t(giveaway.guildId, 'result.link', { url: resultUrl })}`;
    await channel.send(withNonce({
      content,
      allowedMentions: { users: winners.map((w) => w.userId) },
      flags: MessageFlags.SuppressEmbeds,
    }));
  } catch (err) {
    logger.warn(`finalizeMessages: konnte Ergebnis nicht senden:`, err?.message ?? err);
  }

  // Gewinner per DM benachrichtigen (fire-and-forget, Fehler werden geschluckt).
  // Der Coupon-Code steht bewusst NUR hier und nicht in der öffentlichen
  // Ergebnis-Nachricht.
  await dmWinners(client, giveaway, settings, winners, { resultUrl, coupons });
}

/**
 * Ends an active giveaway: draws winners, sets the status, posts the result.
 *
 * Idempotent through an atomic database claim: the ACTIVE -> ENDED transition is a
 * single UPDATE statement, and only the caller whose UPDATE hits a row continues.
 * That holds across processes. An in-memory lock would not: the draw sits between
 * the status check and the status change and spends seconds on REST calls, and in
 * that window a second instance would end the same giveaway twice.
 *
 * The claim deliberately happens BEFORE the draw. If anything fails afterwards the
 * giveaway is ended but has no winner message, which `/greroll <id>` (or
 * `rerollAll`) can fix, since both work on ENDED giveaways and exclude winners
 * that were already recorded. The opposite case, a prize handed out twice, could
 * not be repaired.
 *
 * @returns {Promise<string[]|null>} winnerIds, or null when there was nothing to do
 */
export async function endGiveaway(giveaway, client) {
  const id = giveaway.id;

  let claimed;
  try {
    claimed = await prisma.giveaway.updateMany({
      where: { id, status: 'ACTIVE' },
      data: { status: 'ENDED', endedAt: new Date() },
    });
  } catch (err) {
    logger.error(`endGiveaway(${id}): claim failed:`, err);
    return null;
  }
  if (claimed.count === 0) return null; // already ended/cancelled, or another claim won

  try {
    const fresh = await prisma.giveaway.findUnique({ where: { id } });
    if (!fresh) return null; // deleted between claim and re-read

    const settings = await getSettings(fresh.guildId);
    const guild = await client.guilds.fetch(fresh.guildId).catch(() => null);

    let winnerIds = [];
    const members = new Map();
    if (guild) winnerIds = await selectWinners(fresh, guild, settings, { members });

    // Ziehungsreihenfolge = Preisreihenfolge: der erste Gezogene bekommt Preis 1.
    const winners = assignPrizes(winnerIds, fresh.prizeMode);

    if (winners.length) {
      await prisma.winner.createMany({
        data: winnerRows(id, winners, members),
        skipDuplicates: true,
      });
    }

    // Publish the public result page (returns the URL, or null).
    const resultUrl = await publishResult(client, fresh, settings, winners);

    // Tebex-Coupons: ein eigener Code pro Gewinner, im Store der Guild.
    // No-op, wenn die Guild kein Secret hinterlegt oder das Giveaway keinen
    // Rabatt konfiguriert hat. Fehler brechen das Beenden nicht ab.
    const coupons = await issueCoupons(settings, fresh, winners);

    await finalizeMessages(client, fresh, settings, winners, { resultUrl, coupons });
    await sendGuildLog(client, settings, t(fresh.guildId, 'log.ended', {
      id, title: fresh.title, count: winnerIds.length,
    }));
    if (coupons.size) {
      await sendGuildLog(client, settings, t(fresh.guildId, 'log.coupons', {
        id, count: coupons.size, percent: fresh.couponPercent,
      }));
    }
    return winnerIds;
  } catch (err) {
    logger.error(`endGiveaway(${id}): failed after the claim, giveaway stays ENDED. Draw again with /greroll ${id}:`, err);
    return [];
  }
}

// ── Logging-Channel pro Guild ────────────────────────────────────────────────
/** Postet eine Log-Zeile in den konfigurierten Log-Channel (ohne Pings). */
export async function sendGuildLog(client, settings, content) {
  if (!settings?.logChannel) return;
  try {
    const ch = await client.channels.fetch(settings.logChannel);
    await ch.send(withNonce({ content, allowedMentions: { parse: [] } }));
  } catch (err) {
    logger.warn('sendGuildLog:', err?.message ?? err);
  }
}

// ── Gemeinsame Erstellung (Modal + Vorlage nutzen dies) ──────────────────────

/** "Ending soon" reminder for an end time, or null when off or already past. */
function reminderFor(settings, endAt, now = Date.now()) {
  const reminderMin = Number(settings?.reminderMinutes) || 0;
  if (reminderMin <= 0) return null;
  const r = new Date(endAt.getTime() - reminderMin * 60000);
  return r.getTime() > now ? r : null;
}

/**
 * The database row of a new giveaway.
 *
 * One function for posting now, scheduling for later and the dashboard
 * preview, so the three cannot drift apart: the preview renders exactly the row
 * that creating would store.
 *
 * A `startAt` (Date) makes it SCHEDULED. Its reminder is planned only when it
 * starts, because the reminder setting may change until then.
 */
export function giveawayRecord(settings, {
  id, guildId, channelId, hostId, title, description, prizes = [], prizeMode = 'ALL', winnerMode = 'RANDOM',
  winnersCount, endAt, startAt = null, blacklistRoles, whitelistRoles, bonusRoles,
}) {
  // In INDIVIDUAL mode the number of winners is the number of prizes, not the
  // input. Resolved centrally here so no call site can forget it.
  const mode = normalizePrizeMode(prizeMode);
  const prizeList = Array.isArray(prizes) ? prizes : [];
  const winners = mode === 'INDIVIDUAL' && prizeList.length ? prizeList.length : winnersCount;
  const scheduled = startAt instanceof Date;
  // Bedingungen je Giveaway gehören in den Datensatz, BEVOR die Nachricht rausgeht:
  // Blacklist, Whitelist und Bonus-Lose stehen im Embed. Nachträglich gesetzt
  // (wie die Coupon-Felder) würde die erste Fassung sie verschweigen.
  //
  // Nichts übergeben heißt NULL, also "es gilt die serverweite Einstellung".
  // Eine übergebene (auch leere) Liste ersetzt sie für dieses Giveaway.
  return {
    id, guildId, channelId, hostId, title, description,
    prizes: serializePrizes(prizeList), prizeMode: mode,
    winnerMode: normalizeWinnerMode(winnerMode),
    winnersCount: winners, endAt,
    startAt: scheduled ? startAt : null,
    status: scheduled ? 'SCHEDULED' : 'ACTIVE',
    reminderAt: scheduled ? null : reminderFor(settings, endAt),
    blacklistRoles: blacklistRoles == null ? null : serializeRoleArray(blacklistRoles),
    whitelistRoles: whitelistRoles == null ? null : serializeRoleArray(whitelistRoles),
    bonusRoles: bonusRoles == null ? null : serializeBonusRoles(bonusRoles),
  };
}

/** Sends the giveaway message: embed, button and the optional notify ping. */
export async function sendGiveawayMessage(channel, settings, giveaway) {
  const content = settings.notifyRole ? `<@&${settings.notifyRole}>` : undefined;
  return channel.send(withNonce({
    content,
    embeds: [buildGiveawayEmbed(giveaway, settings, { entryCount: 0 })],
    components: [buildButtonRow(giveaway, settings, { disabled: false })],
    allowedMentions: { roles: settings.notifyRole ? [settings.notifyRole] : [] },
  }));
}

/**
 * Legt ein Giveaway an, postet die Nachricht und speichert die messageId.
 * Bei Sende-Fehler wird der DB-Eintrag wieder entfernt (kein verwaistes Giveaway).
 * @returns {Promise<string>} die Giveaway-ID
 */
export async function postGiveaway(client, channel, settings, input) {
  const id = await generateGiveawayId();
  const giveaway = await createGiveaway(giveawayRecord(settings, { ...input, id, channelId: channel.id, startAt: null }));
  try {
    const msg = await sendGiveawayMessage(channel, settings, giveaway);
    await prisma.giveaway.update({ where: { id }, data: { messageId: msg.id } });
    await sendGuildLog(client, settings, t(input.guildId, 'log.created', { id, title: input.title, user: `<@${input.hostId}>` }));
    return id;
  } catch (err) {
    await prisma.giveaway.delete({ where: { id } }).catch(() => {});
    throw err;
  }
}

/**
 * Stores a giveaway that starts later. No Discord message yet: the scheduler
 * posts it at `startAt` (see startScheduledGiveaway). The channel is passed so
 * the caller has checked it exists now; whether posting works is only known
 * then.
 * @returns {Promise<string>} the giveaway ID
 */
export async function scheduleGiveaway(client, channel, settings, input) {
  if (!(input.startAt instanceof Date)) throw new TypeError('scheduleGiveaway needs a startAt date');
  const id = await generateGiveawayId();
  const giveaway = await createGiveaway(giveawayRecord(settings, { ...input, id, channelId: channel.id }));
  await sendGuildLog(client, settings, t(input.guildId, 'log.scheduled', {
    id, title: giveaway.title, user: `<@${input.hostId}>`, starts: startsLabel(giveaway, 'F'),
  }));
  return id;
}

/** A short, log-safe reason for a failed post. */
function failureReason(err) {
  return String(err?.message ?? err ?? 'unknown error').replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * Starts a scheduled giveaway: claims SCHEDULED -> ACTIVE, then posts the message.
 *
 * Same pattern as endGiveaway. The claim is a single conditional UPDATE, so
 * overlapping ticks (or a second process) post at most once. It sits BEFORE the
 * post, which leaves one window: a crash between claim and post leaves an
 * ACTIVE giveaway without a message, which then ends at endAt without entries.
 * The opposite order could post the message twice.
 *
 * If posting fails (channel gone, permissions missing) the giveaway becomes
 * CANCELLED and the log channel says why. It is never deleted: the shop shows it,
 * and the organiser can see what was planned and create it again.
 *
 * If the giveaway is cancelled or deleted while the message goes out, the
 * message is taken down again instead of being left with a dead button.
 *
 * @returns {Promise<{ok: true, messageId: string} | {ok: false, error: 'post_failed'|'gone'} | null>}
 *          null when there was nothing to do (not due or claimed elsewhere)
 */
export async function startScheduledGiveaway(client, giveaway) {
  const id = giveaway.id;
  let settings;
  try {
    settings = await getSettings(giveaway.guildId);
  } catch (err) {
    logger.error(`startScheduledGiveaway(${id}): settings unavailable, retrying next tick:`, err?.message ?? err);
    return null;
  }

  const { startAt, endAt } = activationTimes(giveaway);
  let claimed;
  try {
    claimed = await prisma.giveaway.updateMany({
      where: { id, status: 'SCHEDULED' },
      data: { status: 'ACTIVE', startAt, endAt, reminderAt: reminderFor(settings, endAt), reminderSent: false },
    });
  } catch (err) {
    logger.error(`startScheduledGiveaway(${id}): claim failed:`, err);
    return null;
  }
  if (claimed.count === 0) return null;

  const fresh = await prisma.giveaway.findUnique({ where: { id } });
  if (!fresh) return null;

  let msg = null;
  try {
    const channel = await client.channels.fetch(fresh.channelId);
    if (!channel || typeof channel.send !== 'function') throw new Error('channel not found');
    msg = await sendGiveawayMessage(channel, settings, fresh);
    const stored = await prisma.giveaway.updateMany({ where: { id, status: 'ACTIVE' }, data: { messageId: msg.id } });
    if (stored.count === 0) {
      await msg.delete?.().catch(() => {});
      return { ok: false, error: 'gone' };
    }
    await sendGuildLog(client, settings, t(fresh.guildId, 'log.started', { id, title: fresh.title }));
    return { ok: true, messageId: msg.id };
  } catch (err) {
    logger.error(`startScheduledGiveaway(${id}): posting failed, the giveaway is cancelled:`, err?.message ?? err);
    if (msg) await msg.delete?.().catch(() => {});
    await prisma.giveaway.updateMany({
      where: { id, status: 'ACTIVE' },
      data: { status: 'CANCELLED', endedAt: new Date() },
    }).catch((e) => logger.error(`startScheduledGiveaway(${id}): could not mark as cancelled:`, e?.message ?? e));
    await sendGuildLog(client, settings, t(fresh.guildId, 'log.start_failed', { id, title: fresh.title, reason: failureReason(err) }));
    return { ok: false, error: 'post_failed' };
  }
}

// ── Pause / Resume ───────────────────────────────────────────────────────────
/** Aktualisiert die aktive Giveaway-Nachricht (Embed + Button-Status). */
export async function editActiveMessage(client, giveaway, settings, { disabled = false, paused = false } = {}) {
  if (!giveaway.messageId) return;
  try {
    const channel = await client.channels.fetch(giveaway.channelId);
    const msg = await channel.messages.fetch(giveaway.messageId);
    const entryCount = await countEntries(giveaway.id);
    const embed = buildGiveawayEmbed(giveaway, settings, { entryCount });
    if (paused) embed.setTitle(`⏸️ ${giveaway.title}`);
    await msg.edit({ embeds: [embed], components: [buildButtonRow(giveaway, settings, { disabled })] });
  } catch (err) {
    logger.warn(`editActiveMessage(${giveaway.id}):`, err?.message ?? err);
  }
}

// Serverweite Einstellungen, die im Embed eines laufenden Giveaways stehen.
// Alles andere (Manager-Rolle, Log-Channel, Reminder, Claim-Text) ist unsichtbar
// und braucht keinen Neuaufbau der Nachricht.
export const EMBED_SETTINGS_KEYS = [
  'lang', 'embedColor', 'buttonEmoji', 'buttonStyle',
  'blacklist', 'whitelist', 'bonusRoles', 'minAccountDays', 'minMemberDays',
];

/**
 * Baut die Nachrichten aller laufenden Giveaways einer Guild neu.
 *
 * Die serverweiten Bedingungen und Bonus-Lose stehen im Embed. Wer sie ändert,
 * ändert damit die Anzeige jedes laufenden Giveaways — ohne diesen Aufruf steht
 * dort weiter der alte Stand, und zwar bis zum nächsten Klick auf den
 * Teilnahme-Button (der nur die Teilnehmerzahl anfasst) oder gar nicht mehr.
 *
 * @returns Anzahl der aufgefrischten Giveaways
 */
export async function refreshActiveEmbeds(client, guildId, settings) {
  const rows = await prisma.giveaway.findMany({
    where: { guildId, status: { in: ['ACTIVE', 'PAUSED'] } },
  });
  for (const giveaway of rows) {
    // editActiveMessage loggt eigene Fehler und wirft nicht: eine gelöschte
    // Nachricht darf die übrigen nicht aufhalten.
    await editActiveMessage(client, giveaway, settings, {
      disabled: giveaway.status !== 'ACTIVE',
      paused: giveaway.status === 'PAUSED',
    });
  }
  return rows.length;
}

/** Pausiert ein aktives Giveaway (Button deaktiviert, Timer eingefroren). */
export async function pauseGiveaway(client, giveaway, settings) {
  const updated = await prisma.giveaway.update({
    where: { id: giveaway.id },
    data: { status: 'PAUSED', pausedAt: new Date() },
  });
  await editActiveMessage(client, updated, settings, { disabled: true, paused: true });
  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.paused', { id: giveaway.id, title: giveaway.title }));
  return updated;
}

/** Setzt ein pausiertes Giveaway fort und verlängert endAt um die Pausendauer. */
export async function resumeGiveaway(client, giveaway, settings) {
  const pausedMs = giveaway.pausedAt ? Date.now() - new Date(giveaway.pausedAt).getTime() : 0;
  const newEndAt = new Date(new Date(giveaway.endAt).getTime() + pausedMs);
  const updated = await prisma.giveaway.update({
    where: { id: giveaway.id },
    data: { status: 'ACTIVE', pausedAt: null, endAt: newEndAt },
  });
  await editActiveMessage(client, updated, settings, { disabled: false, paused: false });
  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.resumed', { id: giveaway.id, title: giveaway.title }));
  return updated;
}

// ── Einzelnen Gewinner ersetzen ──────────────────────────────────────────────
/**
 * Ersetzt EINEN Gewinner eines beendeten Giveaways durch einen neuen (zieht 1,
 * schließt alle bisherigen Gewinner aus). Markiert den alten als rerolled.
 *
 * Der Ersatz erbt den Preis-Slot des Ersetzten. Würde er stattdessen hinten
 * angehängt, verschöbe sich im INDIVIDUAL-Modus die Zuordnung aller übrigen
 * Gewinner, obwohl an deren Preis nichts geändert wurde.
 *
 * @returns {Promise<{userId: string, prizeIndex: number|null}|null>} der neue
 *          Gewinner oder null (kein gültiger Ersatz)
 */
export async function replaceWinner(giveaway, guild, settings, oldUserId) {
  const current = await getWinners(giveaway.id); // alle bisherigen Gewinner ausschließen
  const members = new Map();
  const drawn = await selectWinners(giveaway, guild, settings, { exclude: current.map((w) => w.userId), members });
  const newWinner = drawn[0] ?? null;

  // Kein gültiger Ersatz -> alten Gewinner NICHT verändern (sonst Dateninkonsistenz).
  if (!newWinner) return null;

  const prizeIndex = current.find((w) => w.userId === oldUserId)?.prizeIndex ?? null;
  const profile = memberProfile(members.get(newWinner));

  await prisma.winner.updateMany({
    where: { giveawayId: giveaway.id, userId: oldUserId },
    data: { rerolled: true },
  });
  await prisma.winner.upsert({
    where: { giveawayId_userId: { giveawayId: giveaway.id, userId: newWinner } },
    update: { rerolled: false, prizeIndex, ...profile },
    create: { giveawayId: giveaway.id, userId: newWinner, prizeIndex, ...profile },
  });
  return { userId: newWinner, prizeIndex };
}

// ── Abbrechen mit Discord-Finalisierung (Command + Dashboard teilen sich dies) ─
/**
 * Bricht ein aktives Giveaway ab: Status CANCELLED, Original-Nachricht auf
 * "Cancelled" + Button disabled, Log-Eintrag. Kein Gewinner, keine DMs.
 * @param {string} actor Mention/Label des Auslösers (für den Log)
 * @returns {Promise<object>} das aktualisierte Giveaway
 */
export async function cancelAndFinalize(client, giveaway, settings, { actor } = {}) {
  const updated = await cancelGiveaway(giveaway.id, giveaway.guildId);
  // The message ID comes from the row as it is now, not from the caller's copy:
  // a scheduled giveaway can have been posted between that read and this cancel.
  // A SCHEDULED one that was not posted has no message, and nothing to edit.
  if (updated.messageId) {
    try {
      const channel = await client.channels.fetch(updated.channelId);
      const msg = await channel.messages.fetch(updated.messageId);
      await msg.edit({
        embeds: [buildCancelledEmbed(updated, settings)],
        components: [buildButtonRow(updated, settings, { disabled: true })],
      });
    } catch (err) {
      logger.warn(`cancelAndFinalize(${giveaway.id}): Original-Nachricht nicht editierbar:`, err?.message ?? err);
    }
  }
  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.cancelled', { id: giveaway.id, title: giveaway.title, user: actor }));
  return updated;
}

// ── Delete (dashboard) ───────────────────────────────────────────────────────

// Only giveaways that are over or have not started can be deleted. A running
// one (ACTIVE, PAUSED) would take its entrants' chance with it; it has to be
// ended or cancelled first.
export const DELETABLE_STATUSES = ['ENDED', 'CANCELLED', 'SCHEDULED'];

// Discord error codes that mean the message is already gone.
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

/**
 * Removes the giveaway's Discord message, if it has one.
 * @returns {Promise<'none'|'deleted'|'gone'|'failed'>}
 */
async function deleteGiveawayMessage(client, giveaway) {
  if (!giveaway.messageId) return 'none';
  try {
    const channel = await client.channels.fetch(giveaway.channelId);
    if (!channel) return 'gone';
    const msg = await channel.messages.fetch(giveaway.messageId);
    await msg.delete();
    return 'deleted';
  } catch (err) {
    if (err?.code === UNKNOWN_MESSAGE || err?.code === UNKNOWN_CHANNEL) return 'gone';
    logger.warn(`deleteGiveaway(${giveaway.id}): message ${giveaway.messageId} not deleted:`, err?.message ?? err);
    return 'failed';
  }
}

/** Coupon codes handed out for a giveaway and not revoked (they stay valid in the store). */
export async function countIssuedCoupons(giveawayId) {
  return prisma.giveawayCoupon.count({ where: { giveawayId, revokedAt: null } });
}

/**
 * Deletes a giveaway that is over or has not started, together with its
 * message, entries, winners and coupon records (the last three cascade).
 *
 * The message goes first and the row second. If the row delete fails, a retry
 * finds the message gone and finishes; the other order could leave a message
 * behind whose button points at nothing.
 *
 * The row delete is conditional on the status: a SCHEDULED giveaway can be
 * started by the scheduler between the caller's read and this call, and a
 * running one must not vanish. Issued coupon codes are not revoked in the
 * store; `couponsIssued` tells the dashboard how many there were.
 *
 * @returns {Promise<{ok: true, couponsIssued: number, message: 'none'|'deleted'|'gone'|'failed'}
 *          | {ok: false, error: 'still_running'|'not_found'}>}
 */
export async function deleteGiveaway(client, giveaway, settings, { actor } = {}) {
  if (!DELETABLE_STATUSES.includes(giveaway.status)) return { ok: false, error: 'still_running' };

  const couponsIssued = await countIssuedCoupons(giveaway.id);
  const message = await deleteGiveawayMessage(client, giveaway);

  const removed = await prisma.giveaway.deleteMany({
    where: { id: giveaway.id, guildId: giveaway.guildId, status: { in: DELETABLE_STATUSES } },
  });
  if (removed.count === 0) {
    const still = await prisma.giveaway.findUnique({ where: { id: giveaway.id } });
    return { ok: false, error: still ? 'still_running' : 'not_found' };
  }

  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.deleted', { id: giveaway.id, title: giveaway.title, user: actor }));
  return { ok: true, couponsIssued, message };
}

// ── Reroll (Command + Dashboard teilen sich dies) ────────────────────────────
/**
 * Warnt im Log-Channel, wenn ein neu gezogener Gewinner einen fest eingetragenen
 * Code bekommt.
 *
 * Selbst erzeugte Coupons widerruft der Bot beim Reroll im Store. Einen Code aus
 * einem fremden Shop kann er nicht widerrufen: der ersetzte Gewinner hat ihn
 * bereits per DM und behält ihn. Das lässt sich nicht verhindern, nur sagen —
 * wer den Code sperren will, macht das im Shop des Partners.
 */
async function warnAboutManualCodes(client, giveaway, settings, winners) {
  const affected = winners.filter(({ prizeIndex }) => manualCodeForWinner(giveaway, prizeIndex));
  if (!affected.length) return;
  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.coupon_manual_reroll', {
    id: giveaway.id, count: affected.length,
  }));
}

/**
 * Zieht ALLE Gewinner eines beendeten Giveaways neu (schließt bisherige aus),
 * postet die Ergebnis-Nachricht, schickt DMs, loggt und aktualisiert die
 * öffentliche Ergebnis-Seite.
 * @returns {Promise<string[]>} neue Gewinner-IDs (leer = kein gültiger Ersatz)
 */
export async function rerollAll(client, giveaway, settings, { actor } = {}) {
  const guild = await client.guilds.fetch(giveaway.guildId).catch(() => null);
  const previousWinners = await getWinnerIds(giveaway.id);
  const members = new Map();
  const newWinnerIds = guild ? await selectWinners(giveaway, guild, settings, { exclude: previousWinners, members }) : [];
  if (newWinnerIds.length === 0) return [];

  // Alle Gewinner sind neu, also werden auch die Preis-Slots neu vergeben.
  const newWinners = assignPrizes(newWinnerIds, giveaway.prizeMode);

  await prisma.winner.updateMany({ where: { giveawayId: giveaway.id }, data: { rerolled: true } });
  await prisma.winner.createMany({
    data: winnerRows(giveaway.id, newWinners, members),
    skipDuplicates: true,
  });

  // Die alten Gewinner verlieren ihren Coupon, die neuen bekommen einen eigenen.
  await revokeCoupons(settings, giveaway, previousWinners);
  const coupons = await issueCoupons(settings, giveaway, newWinners);
  await warnAboutManualCodes(client, giveaway, settings, newWinners);

  const resultUrl = await publishResult(client, giveaway, settings, newWinners);

  try {
    const channel = await client.channels.fetch(giveaway.channelId);
    let content = buildRerollContent(giveaway, newWinners);
    if (resultUrl) content += `\n${t(giveaway.guildId, 'result.link', { url: resultUrl })}`;
    await channel.send(withNonce({ content, allowedMentions: { users: newWinnerIds }, flags: MessageFlags.SuppressEmbeds }));
  } catch (err) {
    logger.warn(`rerollAll(${giveaway.id}): Nachricht konnte nicht gepostet werden:`, err?.message ?? err);
  }

  await dmWinners(client, giveaway, settings, newWinners, { resultUrl, coupons });
  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.rerolled', { id: giveaway.id, title: giveaway.title, user: actor }));
  return newWinnerIds;
}

/**
 * Ersetzt EINEN Gewinner eines beendeten Giveaways. Postet Hinweis, DM, Log und
 * aktualisiert die öffentliche Ergebnis-Seite.
 * @returns {Promise<{newWinner?:string, error?:'not_winner'|'no_valid'}>}
 */
export async function rerollSingle(client, giveaway, settings, oldUserId, { actor } = {}) {
  const activeWinners = await getWinnerIds(giveaway.id, { onlyActive: true });
  if (!activeWinners.includes(oldUserId)) return { error: 'not_winner' };

  const guild = await client.guilds.fetch(giveaway.guildId).catch(() => null);
  const replacement = guild ? await replaceWinner(giveaway, guild, settings, oldUserId) : null;
  if (!replacement) return { error: 'no_valid' };
  const newWinner = replacement.userId;

  // Nur der ersetzte Gewinner verliert seinen Coupon, die übrigen behalten ihren.
  await revokeCoupons(settings, giveaway, [oldUserId]);
  // Der Ersatz erbt den Preis-Slot, also auch dessen Paketauswahl.
  const coupons = await issueCoupons(settings, giveaway, [replacement]);
  await warnAboutManualCodes(client, giveaway, settings, [replacement]);

  const resultUrl = await publishResult(client, giveaway, settings, await getWinners(giveaway.id, { onlyActive: true }));

  try {
    const channel = await client.channels.fetch(giveaway.channelId);
    // Im INDIVIDUAL-Modus gehört zur Meldung der Preis, um den es geht.
    const own = prizesForWinner(giveawayPrizes(giveaway), giveaway.prizeMode, replacement.prizeIndex);
    const key = normalizePrizeMode(giveaway.prizeMode) === 'INDIVIDUAL' && own.length ? 'reroll.replaced_prize' : 'reroll.replaced';
    await channel.send(withNonce({
      content: t(giveaway.guildId, key, {
        old: `<@${oldUserId}>`, new: `<@${newWinner}>`, title: giveaway.title, prize: inlinePrizes(own),
      }),
      allowedMentions: { users: [newWinner] },
    }));
  } catch (err) {
    logger.warn(`rerollSingle(${giveaway.id}): Nachricht konnte nicht gepostet werden:`, err?.message ?? err);
  }

  await dmWinners(client, giveaway, settings, [replacement], { resultUrl, coupons });
  await sendGuildLog(client, settings, t(giveaway.guildId, 'log.rerolled', { id: giveaway.id, title: giveaway.title, user: actor }));
  return { newWinner };
}

// ── Daily history per guild (dashboard chart) ────────────────────────────────

export const HISTORY_DEFAULT_DAYS = 90;
export const HISTORY_MAX_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Activity of a guild per UTC day, oldest first, with every day present (a day
 * without activity is a row of zeros, so the dashboard can draw it directly).
 *
 * - created: giveaways created that day (scheduled and cancelled ones included)
 * - ended:   giveaways that ended that day (status ENDED, by endedAt)
 * - entries: entries made that day, across all of the guild's giveaways
 *
 * One aggregated query: three grouped SELECTs in a UNION ALL, the entries
 * joined to Giveaway for the guild filter. It reads what is stored now, so a
 * withdrawn entry, a deleted giveaway and a guild the bot left (its data is
 * deleted) are not in it. The columns are DATETIME holding UTC, which is why
 * DATE_FORMAT yields UTC days without a time zone conversion.
 *
 * @param {string} guildId
 * @param {number} days 1..HISTORY_MAX_DAYS, today included
 * @returns {Promise<{date: string, created: number, ended: number, entries: number}[]>}
 */
export async function getGuildHistory(guildId, days, now = Date.now()) {
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  const since = new Date(today - (days - 1) * DAY_MS);

  const rows = await prisma.$queryRaw`
    SELECT d, SUM(created) AS created, SUM(ended) AS ended, SUM(entries) AS entries
    FROM (
      SELECT DATE_FORMAT(g.createdAt, '%Y-%m-%d') AS d, COUNT(*) AS created, 0 AS ended, 0 AS entries
        FROM \`Giveaway\` g
        WHERE g.guildId = ${guildId} AND g.createdAt >= ${since}
        GROUP BY 1
      UNION ALL
      SELECT DATE_FORMAT(g.endedAt, '%Y-%m-%d'), 0, COUNT(*), 0
        FROM \`Giveaway\` g
        WHERE g.guildId = ${guildId} AND g.status = 'ENDED' AND g.endedAt >= ${since}
        GROUP BY 1
      UNION ALL
      SELECT DATE_FORMAT(e.joinedAt, '%Y-%m-%d'), 0, 0, COUNT(*)
        FROM \`Entry\` e
        JOIN \`Giveaway\` g ON g.id = e.giveawayId
        WHERE g.guildId = ${guildId} AND e.joinedAt >= ${since}
        GROUP BY 1
    ) AS activity
    GROUP BY d`;

  // COUNT comes back as BigInt and SUM as Decimal; both fit a Number here.
  const byDay = new Map(rows.map((r) => [String(r.d), {
    created: Number(String(r.created)),
    ended: Number(String(r.ended)),
    entries: Number(String(r.entries)),
  }]));

  const out = [];
  for (let i = 0; i < days; i++) {
    const date = utcDay(since.getTime() + i * DAY_MS);
    out.push({ date, ...(byDay.get(date) ?? { created: 0, ended: 0, entries: 0 }) });
  }
  return out;
}

// ── Statistik pro Guild ──────────────────────────────────────────────────────
export async function getGuildStats(guildId) {
  const [scheduled, active, paused, ended, cancelled, entries, winners] = await prisma.$transaction([
    prisma.giveaway.count({ where: { guildId, status: 'SCHEDULED' } }),
    prisma.giveaway.count({ where: { guildId, status: 'ACTIVE' } }),
    prisma.giveaway.count({ where: { guildId, status: 'PAUSED' } }),
    prisma.giveaway.count({ where: { guildId, status: 'ENDED' } }),
    prisma.giveaway.count({ where: { guildId, status: 'CANCELLED' } }),
    prisma.entry.count({ where: { giveaway: { guildId } } }),
    prisma.winner.count({ where: { giveaway: { guildId }, rerolled: false } }),
  ]);
  return {
    total: scheduled + active + paused + ended + cancelled,
    scheduled, active, paused, ended, cancelled, entries, winners,
  };
}
