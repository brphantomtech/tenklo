import { createCipheriv, createHash, createHmac } from 'node:crypto';

import { proto } from 'baileys';
import { decryptPollVote } from 'baileys/lib/Utils/process-message.js';
import { describe, expect, it } from 'vitest';

import { assertValidEvent } from '../contracts/index.js';
import { CommandError } from '../errors.js';
import { buildEvent } from '../events/publisher.js';
import { CHANNEL, CORRELATION, TENANT } from '../testing/fakes.js';
import { buildMessageContent } from './content.js';
import { mapContent, pollVoteEventId, selfJids, toPollVotePayload } from './inbound.js';

import type { MessageContent } from '../contracts/index.js';
import type { InboundMessage, PollVotePayload } from './inbound.js';

const SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const POLL_ID = '3EB0C0FFEE0123456789';
const SELF = { id: '5511900000000:7@s.whatsapp.net', lid: '98765432109876:7@lid' };
const VOTER_PN = '5511999990000@s.whatsapp.net';
const VOTER_LID = '123456789012345@lid';
const GROUP = '120363000000000000@g.us';
const OPTIONS: [string, string, string] = ['Sim', 'Não', 'Talvez'];

const poll = (over: Partial<Extract<MessageContent, { kind: 'poll' }>['poll']> = {}): MessageContent => ({
    kind: 'poll',
    poll: { name: 'Vem no sábado?', options: OPTIONS, selectableCount: 1, messageSecret: SECRET.toString('base64'), ...over }
});
const noMedia = () => Promise.reject(new Error('enquete não lê mídia'));

/** Cifra um voto como o WhatsApp faz (a Baileys só tem a volta). */
function encryptVote(selected: string[], creator: string, voter: string): proto.Message.IPollEncValue {
    const plain = proto.Message.PollVoteMessage.encode({
        selectedOptions: selected.map((o) => createHash('sha256').update(o, 'utf8').digest())
    }).finish();
    const k0 = createHmac('sha256', Buffer.alloc(32)).update(SECRET).digest();
    const sign = Buffer.concat([Buffer.from(POLL_ID), Buffer.from(creator), Buffer.from(voter), Buffer.from('Poll Vote'), Buffer.from([1])]);
    const key = createHmac('sha256', k0).update(sign).digest();
    const iv = Buffer.alloc(12, 7);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`${POLL_ID}\u0000${voter}`));
    return { encPayload: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]), encIv: iv };
}

const voteMessage = (vote: proto.Message.IPollEncValue, key: Partial<InboundMessage['key']> = {}): InboundMessage => ({
    key: { remoteJid: VOTER_PN, fromMe: false, id: '3EB0VOTE0001', ...key },
    message: { pollUpdateMessage: { pollCreationMessageKey: { id: POLL_ID, fromMe: true }, vote, senderTimestampMs: 1_796_911_500_123 } },
    messageTimestamp: 1_796_911_500,
    pushName: 'Fulano'
});

function publishable(msg: InboundMessage, pnByLid?: Map<string, string>): PollVotePayload {
    const result = toPollVotePayload(msg, selfJids(SELF), pnByLid);
    if (!result.publish) throw new Error(`não publicou: ${result.reason}`);
    assertValidEvent(
        buildEvent(
            { tenantId: TENANT, channelId: CHANNEL, correlationId: CORRELATION },
            'poll.vote',
            pollVoteEventId(result.payload.providerMessageId),
            result.payload
        )
    );
    return result.payload;
}

/** Abre o voto como o core: tenta os pares de candidatos até a tag do GCM conferir. */
function open(payload: PollVotePayload): string[] {
    const vote = { encPayload: Buffer.from(payload.vote.encPayload, 'base64'), encIv: Buffer.from(payload.vote.encIv, 'base64') };
    for (const pollCreatorJid of payload.vote.creatorJids) {
        for (const voterJid of payload.vote.voterJids) {
            try {
                const opened = decryptPollVote(vote, { pollCreatorJid, pollMsgId: payload.pollProviderMessageId, pollEncKey: SECRET, voterJid });
                return (opened.selectedOptions ?? []).map((h) => OPTIONS.find((o) => createHash('sha256').update(o).digest().equals(Buffer.from(h))) ?? '?');
            } catch {
                // par errado: a tag não confere
            }
        }
    }
    throw new Error('nenhum par de endereços abriu o voto');
}

describe('enquete: envio', () => {
    it('vira poll da Baileys com o segredo do core', async () => {
        const content = await buildMessageContent(poll(), noMedia, 100);
        expect(content).toEqual({ poll: { name: 'Vem no sábado?', values: OPTIONS, selectableCount: 1, messageSecret: SECRET } });
    });

    it('selectableCount maior que as opções é recusado', async () => {
        const failure = await buildMessageContent(poll({ selectableCount: 4 }), noMedia, 100).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(CommandError);
        expect((failure as CommandError).code).toBe('UNSUPPORTED_CONTENT');
    });
});

describe('enquete: voto', () => {
    it('voto em conversa individual sai cifrado, válido no contrato, e abre com o segredo', () => {
        const payload = publishable(voteMessage(encryptVote(['Não'], '5511900000000@s.whatsapp.net', VOTER_PN)));
        expect(payload).toMatchObject({
            providerMessageId: '3EB0VOTE0001',
            pollProviderMessageId: POLL_ID,
            chat: { type: 'contact', externalId: VOTER_PN },
            from: { externalId: VOTER_PN, phone: '5511999990000', name: 'Fulano' },
            sentAt: new Date(1_796_911_500_123).toISOString()
        });
        expect(payload.vote.creatorJids).toEqual(['5511900000000@s.whatsapp.net', '98765432109876@lid']);
        expect(open(payload)).toEqual(['Não']);
    });

    it('voto cifrado com os @lid (contato e número conectado) também abre', () => {
        const msg = voteMessage(encryptVote(['Sim', 'Talvez'], '98765432109876@lid', VOTER_LID), { remoteJid: VOTER_LID, remoteJidAlt: VOTER_PN });
        const payload = publishable(msg);
        expect(payload.vote.voterJids).toEqual([VOTER_PN, VOTER_LID]);
        expect(payload.chat.externalId).toBe(VOTER_PN);
        expect(open(payload)).toEqual(['Sim', 'Talvez']);
    });

    it('LID sem endereço alternativo usa o telefone resolvido pela sessão', () => {
        const msg = voteMessage(encryptVote(['Sim'], '5511900000000@s.whatsapp.net', VOTER_PN), { remoteJid: VOTER_LID });
        const payload = publishable(msg, new Map([[VOTER_LID, VOTER_PN]]));
        expect(payload.vote.voterJids).toEqual([VOTER_LID, VOTER_PN]);
        expect(open(payload)).toEqual(['Sim']);
    });

    it('voto em grupo: a conversa é o grupo e o votante é o participante', () => {
        const msg = voteMessage(encryptVote(['Sim'], '5511900000000@s.whatsapp.net', VOTER_PN), { remoteJid: GROUP, participant: VOTER_PN });
        const payload = publishable(msg);
        expect(payload.chat).toEqual({ type: 'group', externalId: GROUP });
        expect(payload.from.externalId).toBe(VOTER_PN);
        expect(open(payload)).toEqual(['Sim']);
    });

    it('retirada do voto (seleção vazia) também é publicada', () => {
        expect(open(publishable(voteMessage(encryptVote([], '5511900000000@s.whatsapp.net', VOTER_PN))))).toEqual([]);
    });

    it('descarta voto próprio, sem a enquete, sem a parte cifrada ou sem o número conectado', () => {
        const vote = encryptVote(['Sim'], '5511900000000@s.whatsapp.net', VOTER_PN);
        expect(toPollVotePayload(voteMessage(vote, { fromMe: true }), selfJids(SELF))).toMatchObject({ publish: false, reason: 'própria' });
        const noPoll = { ...voteMessage(vote), message: { pollUpdateMessage: { vote } } };
        expect(toPollVotePayload(noPoll, selfJids(SELF))).toMatchObject({ publish: false, reason: 'voto sem a enquete' });
        expect(toPollVotePayload(voteMessage({}), selfJids(SELF))).toMatchObject({ publish: false, reason: 'voto sem a parte cifrada' });
        expect(toPollVotePayload(voteMessage(vote), [])).toMatchObject({ publish: false });
    });

    it('o voto continua fora do message.received', () => {
        const msg = voteMessage(encryptVote(['Sim'], '5511900000000@s.whatsapp.net', VOTER_PN));
        expect(mapContent(msg.message)).toMatchObject({ ok: false });
    });
});
