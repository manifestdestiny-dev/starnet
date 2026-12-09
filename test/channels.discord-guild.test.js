/* node test/channels.discord-guild.test.js — Discord SERVER CHANNELS.
   The binding used to be DM-only. A server-channel message now reaches the generic adapter's group discipline
   (closed until the owner admits the channel; answer only when addressed), which needs three facts from the
   Discord side: who the message mentions, whether it replies to us, and our own id. Every "delivered" case
   here has a control that must stay silent: an unadmitted channel, and an admitted one nobody addressed us in. */
'use strict';
const A = require('./_assert.js');
const { makeDiscordAdapter, normalize, botIdFromToken } = require('../sidecar/channels/discord.js');
const { makeDiscordTransport } = require('../sidecar/channels/discord.transport.js');

const tick = () => new Promise(r => setTimeout(r, 0));
const BOT = '424242424242424242';
const TOKEN = Buffer.from(BOT).toString('base64').replace(/=+$/, '') + '.GaBcDe.signature';
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, async json() { return body; }, headers: { get: () => undefined } });
const user = (id, name) => ({ id, username: name });
const botUser = { id: BOT, username: 'titus', bot: true };

(async () => {
  // ---- A. our id from the token ----
  A.eq(botIdFromToken(TOKEN), BOT, 'the bot id is the first token part, base64-decoded');
  A.eq(botIdFromToken('T'), '', 'a token without that shape yields no id (never a guess)');
  A.eq(botIdFromToken(''), '', 'no token, no id');

  // ---- B. normalize(raw, botId): what a server-channel message says about addressing ----
  {
    const plain = normalize({ id: '1', channel_id: 'c1', guild_id: 'g', content: 'lunch?', author: user('7', 'ana') }, BOT);
    A.eq(plain.message.chatType, 'group', 'a guild message is a group message');
    A.eq(plain.message.mentions, undefined, 'no mention, no reply -> no mentions field (old shape kept)');

    const at = normalize({ id: '2', channel_id: 'c1', guild_id: 'g', content: '<@' + BOT + '> check the logs',
      mentions: [botUser], author: user('7', 'ana') }, BOT);
    A.eq(at.message.mentions, [BOT], 'an @mention is reported by id');
    A.eq(at.message.text, 'check the logs', 'the leading @mention of us is removed from the text');

    const nick = normalize({ id: '3', channel_id: 'c1', guild_id: 'g', content: '<@!' + BOT + '>   /allow',
      mentions: [botUser], author: user('1', 'owner') }, BOT);
    A.eq(nick.message.text, '/allow', '"@bot /allow" reads as the command /allow (nickname-mention form too)');

    const other = normalize({ id: '4', channel_id: 'c1', guild_id: 'g', content: '<@999> hello',
      mentions: [user('999', 'bob')], author: user('7', 'ana') }, BOT);
    A.eq(other.message.text, '<@999> hello', 'a mention of someone else is left in the text');
    A.eq(other.message.mentions, ['999'], '...and reported as theirs, not ours');

    const reply = normalize({ id: '5', channel_id: 'c1', guild_id: 'g', content: 'and the second one?', mentions: [],
      referenced_message: { id: '4a', content: 'Here is the first.', author: botUser }, author: user('7', 'ana') }, BOT);
    A.eq(reply.message.mentions, [BOT], 'a reply to OUR message addresses us even without a ping');
    A.eq(reply.message.replyTo, { text: 'Here is the first.', userName: 'titus', fromBot: true }, 'the quoted message rides along');

    const replyOther = normalize({ id: '6', channel_id: 'c1', guild_id: 'g', content: 'agreed', mentions: [],
      referenced_message: { id: '4b', content: 'ship it', author: user('999', 'bob') }, author: user('7', 'ana') }, BOT);
    A.eq(replyOther.message.mentions, undefined, 'a reply to someone else does not address us');

    A.eq(normalize({ id: '7', channel_id: 'c1', guild_id: 'g', content: '<@' + BOT + '>', mentions: [botUser], author: user('7', 'ana') }, BOT),
      { offset: '7', message: null }, 'a bare @mention carries nothing to run');
    A.eq(normalize({ id: '8', channel_id: 'c1', guild_id: 'g', content: '', author: user('7', 'ana') }, BOT),
      { offset: '8', message: null }, 'no text (Discord withheld it: not addressed to us) -> nothing delivered');
    A.eq(normalize({ id: '9', channel_id: 'd1', content: 'hi', author: user('1', 'owner') }, BOT).message,
      { chatId: 'd1', chatType: 'dm', userId: '1', userName: 'owner', text: 'hi', messageId: '9' }, 'a DM keeps the exact old shape');
  }

  // ---- C. end to end through the real transport + adapter ----
  async function run(messages, opts) {
    const inbox = [];
    const connectGateway = ({ onMessage }) => { for (const m of messages) onMessage(m); return { close() {} }; };
    const transport = makeDiscordTransport({ fetch: async () => resp(200, { id: 'sent' }), token: TOKEN, connectGateway, parkMs: 1,
      sleep: () => new Promise(r => setTimeout(r, 1)) });   // a real yield: an empty poll must not starve the timers the controls wait on
    const a = makeDiscordAdapter(Object.assign({
      transport, token: TOKEN, ownerUserId: '1', onInbound: m => inbox.push(m), clock: { now: () => 1 }, dropPendingOnConnect: false
    }, opts || {}));
    await a.connect();
    for (let i = 0; i < 30; i++) await tick();
    await a.disconnect();
    return inbox;
  }
  const admitted = new Set(['c-open']);
  const allowedChats = (chatId) => admitted.has(String(chatId));
  const guild = (id, channel, content, extra) => Object.assign({ id, channel_id: channel, guild_id: 'g', content, author: user('7', 'ana') }, extra || {});
  const pinged = (id, channel, rest) => guild(id, channel, '<@' + BOT + '> ' + rest, { mentions: [botUser] });

  {
    // CONTROL 1: a channel the owner never admitted stays silent, mention or not.
    A.eq((await run([pinged('10', 'c-closed', 'hello?')], { allowedChats })).length, 0, 'CONTROL: an unadmitted channel is ignored even when we are mentioned');
    // CONTROL 2: an admitted channel where nobody addressed us stays silent (text present, as with MESSAGE_CONTENT).
    A.eq((await run([guild('11', 'c-open', 'anyone seen the build?')], { allowedChats })).length, 0, 'CONTROL: an admitted channel is ignored when we are not addressed');
    // CONTROL 3: mentioning someone else is not addressing us.
    A.eq((await run([guild('12', 'c-open', '<@999> ping', { mentions: [user('999', 'bob')] })], { allowedChats })).length, 0, 'CONTROL: a mention of another user is ignored');

    const got = await run([pinged('13', 'c-open', 'summarise the thread')], { allowedChats });
    A.eq(got.length, 1, 'an @mention in an admitted channel is delivered');
    A.eq([got[0].chatId, got[0].chatType, got[0].userId, got[0].text], ['c-open', 'group', '7', 'summarise the thread'],
      '...as a group message from that member (not the owner), with the mention stripped');

    const rep = await run([guild('14', 'c-open', 'go on', { mentions: [], referenced_message: { id: 'x', content: 'Part one.', author: botUser } })], { allowedChats });
    A.eq(rep.length, 1, 'a reply to our message in an admitted channel is delivered');

    const named = await run([guild('15', 'c-open', 'Titus, what do you think?')], { allowedChats, mentionPatterns: () => ['Titus'] });
    A.eq(named.length, 1, 'being called by the agent name is being addressed');

    const free = await run([guild('16', 'c-open', 'anyone seen the build?')], { allowedChats, requireMention: () => false });
    A.eq(free.length, 1, '/mention off (requireMention false) answers every message in an admitted channel');

    // DMs are untouched: the owner is answered, a stranger is not.
    const dm = await run([{ id: '17', channel_id: 'dm-owner', content: 'status', author: user('1', 'owner') },
                          { id: '18', channel_id: 'dm-ana', content: 'status', author: user('7', 'ana') }], { allowedChats });
    A.eq(dm.map(m => m.chatId), ['dm-owner'], 'DMs stay owner-only: the owner runs, a stranger DM does not');
  }

  // ---- D. the transport reports the gateway's bot id once READY has landed ----
  {
    let state = { botUserId: null };
    const transport = makeDiscordTransport({ fetch: async () => resp(200, {}), token: 'T', parkMs: 1, sleep: () => Promise.resolve(),
      connectGateway: () => ({ close() {}, _state: () => state }) });
    A.eq(transport.botUserId(), '', 'no id before the gateway is open');
    transport.connect();
    A.eq(transport.botUserId(), '', 'no id before READY');
    state = { botUserId: BOT };
    A.eq(transport.botUserId(), BOT, 'the READY id is readable through the transport');
  }

  // ---- E. guest DMs: a listed user's DM is answered with a channel member's rights; nobody else's is ----
  {
    const dmOf = (id, channel, uid, name, text) => ({ id, channel_id: channel, content: text, author: user(uid, name) });
    const three = [dmOf('20', 'dm-owner', '1', 'owner', 'status'), dmOf('21', 'dm-ana', '7', 'ana', 'hello titus'), dmOf('22', 'dm-bob', '999', 'bob', 'let me in')];

    // CONTROL: with no guest list, only the owner's DM runs (the old behaviour, unchanged).
    A.eq((await run(three, { allowedChats })).map(m => m.chatId), ['dm-owner'], 'CONTROL: no guest list -> DMs stay owner-only');

    const got = await run(three, { allowedChats, dmGuests: () => ['7'] });
    A.eq(got.map(m => m.chatId), ['dm-owner', 'dm-ana'], 'a listed guest DM is delivered; an unlisted stranger DM is not');
    A.eq(got[0].chatType, 'dm', 'the owner DM is still a DM, with the owner powers that hang off it');
    A.eq([got[1].chatType, got[1].userId, got[1].text], ['group', '7', 'hello titus'],
      'the guest DM arrives as a channel member message (no owner powers), with no @mention needed');

    const ownerListed = await run([dmOf('23', 'dm-owner', '1', 'owner', 'status')], { allowedChats, dmGuests: ['1'] });
    A.eq(ownerListed.map(m => m.chatType), ['dm'], 'listing the owner as a guest never demotes the owner');

    // a guest cannot claim the bot: an unpaired bot plus a guest's pair attempt leaves it unowned
    const claims = [];
    const noOwner = await run([dmOf('24', 'dm-ana', '7', 'ana', 'pair ABCDE-FGHIJ')],
      { allowedChats, dmGuests: ['7'], ownerUserId: '', ownerAdmission: () => true, onOwnerClaim: u => claims.push(u) });
    A.eq(claims, [], 'a guest DM never claims ownership');
    A.eq(noOwner.every(m => m.chatType === 'group'), true, 'and is never presented as an owner DM');

    // the list is read per message: taking someone off it closes their DM again
    let list = ['7'];
    const inbox = [];
    let push = null;
    const transport = makeDiscordTransport({ fetch: async () => resp(200, { id: 's' }), token: TOKEN, parkMs: 1,
      sleep: () => new Promise(r => setTimeout(r, 1)), connectGateway: ({ onMessage }) => { push = onMessage; return { close() {} }; } });
    const a = makeDiscordAdapter({ transport, token: TOKEN, ownerUserId: '1', onInbound: m => inbox.push(m), clock: { now: () => 1 },
      dropPendingOnConnect: false, allowedChats, dmGuests: () => list });
    await a.connect();
    for (let i = 0; i < 10 && !push; i++) await tick();
    push(dmOf('25', 'dm-ana', '7', 'ana', 'first'));
    for (let i = 0; i < 20; i++) await tick();
    list = [];
    push(dmOf('26', 'dm-ana', '7', 'ana', 'second'));
    for (let i = 0; i < 20; i++) await tick();
    await a.disconnect();
    A.eq(inbox.map(m => m.text), ['first'], 'removed from the guest list -> the next DM is refused');
  }

  A.report('channels.discord-guild.test');
})().catch(e => { console.error(e); process.exit(1); });
