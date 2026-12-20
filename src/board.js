import { MessageFlags } from 'discord.js';

const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_CHANNEL = 10003;

/** The channel/message a board was last posted as, from bot_state. */
export function savedBoard(store, key) {
  const [channelId, messageId] = (store.getState(key) ?? '/').split('/');
  return { channelId, messageId };
}

/**
 * Keeps one bot message (a board) per key, editing it in place. Posts a new one if it was deleted, and
 * tidies up the old one if the channel changed. The message id is kept in bot_state so it survives restarts.
 */
export async function keepBoard({ client, store, key, channelId, payload }) {
  const saved = savedBoard(store, key);
  const channel = await client.channels.fetch(channelId);
  if (saved.channelId === channelId && saved.messageId) {
    try {
      const message = await channel.messages.fetch(saved.messageId);
      await message.edit(payload);
      return message;
    } catch (err) {
      if (err.code !== UNKNOWN_MESSAGE) throw err; // someone deleted the board; post a new one
    }
  } else if (saved.channelId && saved.messageId) {
    client.channels.fetch(saved.channelId)
      .then((c) => c.messages.delete(saved.messageId))
      .catch((err) => { if (![UNKNOWN_MESSAGE, UNKNOWN_CHANNEL].includes(err.code)) console.warn('Old board not deleted:', err.message); });
  }
  const message = await channel.send({ ...payload, flags: MessageFlags.SuppressNotifications });
  message.pin().catch(() => {}); // needs Pin Messages; the board works without it
  store.setState(key, `${channelId}/${message.id}`);
  return message;
}
