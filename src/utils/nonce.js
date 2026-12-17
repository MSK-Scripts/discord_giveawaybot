// Message nonces against duplicate posts.
//
// @discordjs/rest sends a request again when Discord has not answered within
// its timeout (15 s) or the connection was reset. For a GET that is harmless.
// For a message POST it is not: Discord has usually created the message
// already, and the retry creates a second one. That is how giveaways and
// reroll notices appeared twice, exactly 15 seconds apart.
//
// With `nonce` plus `enforce_nonce` Discord recognises the retry: a second
// create with the same nonce from the same author within a few minutes
// returns the existing message instead of posting a new one. The retry sends
// the body that was serialised for the first attempt, so it carries the same
// nonce.
//
// Deliberately not the client-wide `enforceNonce` option: that also puts a
// nonce into interaction replies and webhook calls, whose payloads have no
// such field in the API. Here it goes only where a message is created in a
// channel or a DM.
import { SnowflakeUtil } from 'discord.js';

/**
 * Returns the message options with a fresh nonce that Discord enforces.
 * One call per message: every call produces a new nonce.
 * @template {object} T
 * @param {T} options message create options for channel.send / user.send
 * @returns {T & { nonce: string, enforceNonce: true }}
 */
export function withNonce(options) {
  return { ...options, nonce: SnowflakeUtil.generate().toString(), enforceNonce: true };
}

export default withNonce;
