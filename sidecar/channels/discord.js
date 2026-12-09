/* sidecar/channels/discord.js — the Discord platform binding for the generic channel adapter (P3.2).

   The analogue of telegram.js: it supplies ONLY the wire translation (normalize) + the limit (2000) and hands the
   rest to the transport-agnostic adapter (owner/DM admission, one-per-chat inflight, resend, SSE status). Inbound
   messages arrive over the gateway (see discord.transport.js); each raw MESSAGE_CREATE payload is mapped here.

   normalize(rawMessage) -> { offset, message } | null
     - null                         : not a real message (no id) — skip, don't advance
     - { offset, message: null }    : a bot/self message or a non-text payload — advance, deliver nothing
     - { offset, message: {...} }   : a real user message, in the adapter's neutral InboundMessage shape */
'use strict';
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./adapter.js'), require('./discord.transport.js'));
  } else {
    root.SK = root.SK || {}; root.SK.channels = root.SK.channels || {};
    root.SK.channels.discord = factory(root.SK.channels.adapter, root.SK.channels.discordTransport);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (adapterMod, transportMod) {
  'use strict';
  const { makeChannelAdapter } = adapterMod;
  const { makeDiscordTransport } = transportMod;

  const MAX_MESSAGE_LENGTH = 2000;          // Discord's per-message content cap

  /* Our own user id, read from the bot token: its first dot-separated part is the id in base64. The gateway
     learns the same id on READY, but that arrives after the adapter is built and lives inside the transport;
     the token is in hand from the start, so the mention gate is armed before the first message. '' when the
     token does not have that shape (a test double), which leaves the gate to the gateway's answer. */
  function botIdFromToken(token) {
    try {
      const head = String(token || '').split('.')[0];
      if (!head) return '';
      const id = Buffer.from(head, 'base64').toString('utf8');
      return /^\d{5,25}$/.test(id) ? id : '';
    } catch (_) { return ''; }
  }

  /* normalize(rawMessage, botId?) — botId is OUR user id when known. With it, a server-channel message can be
     told to address us: an @mention arrives as "<@id>" in the text and as a user in `mentions`, and a reply to
     one of our messages carries it in `referenced_message`. Both are reported in `mentions` (ids, as strings);
     the generic adapter decides what to do with that. A leading "<@id>" is removed from the text so
     "@bot /allow" reads as the command "/allow", the way Telegram's "/allow@bot" does. */
  function normalize(m, botId) {
    if (!m || m.id == null) return null;                       // not a message -> skip without advancing
    const offset = String(m.id);
    const author = m.author || {};
    if (author.bot) return { offset, message: null };          // never act on a bot/self message
    if (typeof m.content !== 'string' || !m.content) return { offset, message: null };   // non-text -> deliver nothing
    const me = String(botId || '');
    let text = m.content;
    if (me) text = text.replace(new RegExp('^\\s*<@!?' + me + '>\\s*'), '');
    if (!text) return { offset, message: null };               // a bare @mention says nothing to run
    const message = {
      chatId: String(m.channel_id),
      chatType: m.guild_id ? 'group' : 'dm',                 // a DM has no guild
      userId: String(author.id),
      userName: author.global_name || author.username || String(author.id),
      text: text,
      messageId: String(m.id)        // the adapter stamps ts from its injected clock
    };
    const mentions = [];
    for (const u of (Array.isArray(m.mentions) ? m.mentions : [])) {
      if (u && u.id != null && mentions.indexOf(String(u.id)) === -1) mentions.push(String(u.id));
    }
    const ref = (m.referenced_message && typeof m.referenced_message === 'object') ? m.referenced_message : null;
    if (ref) {
      const ra = ref.author || {};
      // a reply to one of OUR messages addresses us, whether or not Discord also pinged us for it
      if (me && String(ra.id) === me && mentions.indexOf(me) === -1) mentions.push(me);
      if (typeof ref.content === 'string' && ref.content) {
        const replyTo = { text: ref.content };
        const who = ra.global_name || ra.username;
        if (who) replyTo.userName = String(who);
        if (ra.bot) replyTo.fromBot = true;
        message.replyTo = replyTo;
      }
    }
    if (mentions.length) message.mentions = mentions;          // additive — a plain DM keeps the exact old shape
    return { offset, message };
  }

  /* makeOwnerCheck(ownerId, coOwners) -> isOwner(msg). A station shared by a few people has ONE paired owner (the
     pairing code names it) and may list CO-OWNERS: Discord user ids the host trusts with the owner-only commands
     (/routine, /model, /allow ...), in any chat. Both arguments are values or functions read per message. Ids
     come from Discord's own author field, never from message text. Until an owner is paired nobody is one. */
  function makeOwnerCheck(ownerId, coOwners) {
    const read = (v) => { try { return (typeof v === 'function') ? v() : v; } catch (_) { return null; } };
    return function isOwner(msg) {
      const uid = String(msg && msg.userId != null ? msg.userId : '').trim();
      const own = String(read(ownerId) || '').trim();
      if (!uid || !own) return false;
      if (uid === own) return true;
      const list = read(coOwners);
      return Array.isArray(list) && list.some(id => String(id == null ? '' : id).trim() === uid);
    };
  }

  function makeDiscordAdapter(opts) {
    const o = opts || {};
    const transport = o.transport || makeDiscordTransport({
      fetch: o.fetch, token: o.token, connectGateway: o.connectGateway, apiBase: o.apiBase, sleep: o.sleep
    });
    // our id: the gateway's own answer once READY lands (transport.botUserId), else the one in the token
    const tokenBotId = botIdFromToken(o.token);
    const botId = () => {
      let live = '';
      try { if (typeof transport.botUserId === 'function') live = String(transport.botUserId() || ''); } catch (_) {}
      return live || tokenBotId;
    };
    /* GUEST DMs. A DM is the owner's alone: every owner power (commands, approvals, Full Power) hangs off "this
       is a DM", so a second person cannot simply be let in. A listed GUEST is instead heard as a member of a
       one-person channel that is already open and needs no @mention: their DM reaches the agent with exactly
       the rights a server-channel member has, and none of the owner's. `dmGuests` is a list of Discord user
       ids or a function returning one, read per message. The owner is never a guest, even if listed. */
    const guestIds = () => {
      let raw;
      try { raw = (typeof o.dmGuests === 'function') ? o.dmGuests() : o.dmGuests; } catch (_) { raw = null; }
      const out = new Set();
      for (const id of (Array.isArray(raw) ? raw : [])) { const s = String(id == null ? '' : id).trim(); if (s) out.add(s); }
      return out;
    };
    const guestChats = new Set();   // DM channel ids seen from a guest, so the two gates below know them
    let adapter = null;
    const ownerNow = () => { try { return String((adapter && adapter._internals && adapter._internals.owner) || o.ownerUserId || ''); } catch (_) { return ''; } };
    const normalizeWithGuests = (raw) => {
      const n = normalize(raw, botId());
      const m = n && n.message;
      if (m && m.chatType === 'dm') {
        const isGuest = m.userId !== ownerNow() && guestIds().has(m.userId);
        if (isGuest) { guestChats.add(m.chatId); m.chatType = 'group'; }
        else guestChats.delete(m.chatId);   // removed from the list: the DM is a stranger's again
      }
      return n;
    };
    const baseAllowed = (chatId) => {
      const a = o.allowedChats;
      if (typeof a === 'function') { try { return a(chatId) === true; } catch (_) { return false; } }
      if (Array.isArray(a)) return a.map(String).indexOf(String(chatId)) !== -1;
      return !!(a && typeof a.has === 'function' && a.has(String(chatId)));
    };
    /* THREADS (opt-in: `replyInThread`). An @mention in an admitted channel opens a thread on that message and
       the conversation moves into it: the message is delivered as the thread's first, the reply lands in the
       thread, and inside one of OUR threads nobody has to @mention us again. Each thread is its own chat, so
       its own conversation. A thread is open exactly while its parent channel is admitted. Commands ("/allow")
       stay in the channel. When the thread cannot be created (no permission) the message is answered in the
       channel as before. Hearing un-mentioned thread messages needs Discord's Message Content intent. */
    const threadsOn = () => { try { return ((typeof o.replyInThread === 'function') ? o.replyInThread() : o.replyInThread) === true; } catch (_) { return false; } };
    const threadParent = new Map();   // thread id -> parent channel id, for threads WE opened
    const notOurThread = new Set();   // channel ids already looked up and found not to be one
    const THREAD_TYPES = [10, 11, 12];
    const threadName = (text) => String(text || '').replace(/<[@#][!&]?\d+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Chat';
    async function routeThread(raw) {
      if (!raw || !raw.guild_id || raw.id == null || raw.channel_id == null || (raw.author && raw.author.bot) || !threadsOn()) return raw;
      const me = botId();
      if (!me) return raw;
      const cid = String(raw.channel_id);
      if (threadParent.has(cid)) return raw;
      if (baseAllowed(cid)) {
        const n = normalize(raw, me);
        const msg = n && n.message;
        if (!msg || (msg.mentions || []).indexOf(me) === -1 || /^\//.test(msg.text)) return raw;
        if (typeof transport.startThread !== 'function') return raw;
        const made = await transport.startThread(cid, String(raw.id), threadName(msg.text));
        if (!made || !made.ok || !made.threadId) return raw;
        threadParent.set(made.threadId, cid);
        return Object.assign({}, raw, { channel_id: made.threadId });
      }
      // an unknown channel: one of our threads from before a restart? Ask once and remember the answer.
      if (notOurThread.has(cid) || typeof transport.getChannel !== 'function') return raw;
      const ch = await transport.getChannel(cid);
      if (ch && ch.ok && THREAD_TYPES.indexOf(ch.type) !== -1 && ch.ownerId === me && ch.parentId) threadParent.set(cid, ch.parentId);
      else if (ch && (ch.ok || ch.status === 403 || ch.status === 404)) {   // a failed lookup (network, 5xx) is asked again
        if (notOurThread.size > 5000) notOurThread.clear();
        notOurThread.add(cid);
      }
      return raw;
    }
    const threadOpen = (chatId) => { const p = threadParent.get(String(chatId)); return p != null && baseAllowed(p); };
    // A host that never offers `replyInThread` keeps the transport exactly as it was handed in.
    let threadedTransport = transport;
    if (o.replyInThread !== undefined) {
      threadedTransport = Object.create(transport);
      threadedTransport.getUpdates = function (args) {
        const polled = transport.getUpdates(args);
        if (!threadsOn()) return polled;
        return Promise.resolve(polled).then(async (raws) => {
          if (!Array.isArray(raws) || !raws.length) return raws;
          const out = [];
          for (const raw of raws) { let r = raw; try { r = await routeThread(raw); } catch (_) { r = raw; } out.push(r); }
          return out;
        });
      };
    }
    const baseRequireMention = (chatId) => (typeof o.requireMention === 'function') ? o.requireMention(chatId) : o.requireMention;
    adapter = makeChannelAdapter({
      transport: threadedTransport,
      normalize: normalizeWithGuests,
      name: 'discord',
      maxMessageLength: MAX_MESSAGE_LENGTH,
      allowedChats: (chatId) => guestChats.has(String(chatId)) || baseAllowed(chatId) || threadOpen(chatId),
      // SERVER CHANNELS: the same group discipline Telegram has. `mentions` carries user ids here, so the name
      // the gate compares against is our id. The three settings below are the chat's own, read per message.
      botUsername: botId,
      requireMention: (chatId) => (guestChats.has(String(chatId)) || threadParent.has(String(chatId))) ? false : baseRequireMention(chatId),   // a guest DM or one of our threads needs no @mention
      mentionPatterns: o.mentionPatterns,
      observeUnmentioned: o.observeUnmentioned,
      ownerUserId: o.ownerUserId,
      onOwnerClaim: o.onOwnerClaim,
      ownerAdmission: o.ownerAdmission,   // one-time pairing code (index.js channelOwnerAdmission)
      onInbound: o.onInbound,
      onCallback: o.onCallback,
      onStatus: o.onStatus,
      onMembership: o.onMembership,   // our own membership changed (blocked/kicked) — the hub stops retrying that chat
      sendNotice: o.sendNotice,       // the host's outbound contract for an "I was offline" notice (adapter.js), when wired
      onDelivery: o.onDelivery,       // per-send outcome (delivery health), separate from poll health
      clock: o.clock,
      sleep: o.sleep,
      dropPendingOnConnect: o.dropPendingOnConnect,   // gateway pushes only post-connect, but forward it for parity/tests
      startOffset: o.startOffset
    });
    return adapter;
  }

  return { makeDiscordAdapter, makeOwnerCheck, normalize, botIdFromToken, MAX_MESSAGE_LENGTH };
});
