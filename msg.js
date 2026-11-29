const {
    downloadContentFromMessage,
    getContentType,
    jidNormalizedUser
} = require('@whiskeysockets/baileys');

function extractTextFromMessage(message) {
    if (!message || typeof message !== 'object') return '';
    return (
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        message.buttonsResponseMessage?.selectedButtonId ||
        message.templateButtonReplyMessage?.selectedId ||
        message.listResponseMessage?.singleSelectReply?.selectedRowId ||
        ''
    );
}

function getQuotedInfo(message, chatJid) {
    const contextInfo =
        message?.extendedTextMessage?.contextInfo ||
        message?.imageMessage?.contextInfo ||
        message?.videoMessage?.contextInfo ||
        message?.audioMessage?.contextInfo ||
        message?.documentMessage?.contextInfo ||
        null;

    if (!contextInfo?.quotedMessage) return null;

    const quotedMsg = contextInfo.quotedMessage;
    const typeKey = getContentType(quotedMsg);
    const innerMsg = (typeKey && quotedMsg[typeKey]) || Object.values(quotedMsg)[0] || {};

    return {
        key: {
            remoteJid: contextInfo.remoteJid || chatJid,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant
        },
        mtype: typeKey,
        message: quotedMsg,
        msg: innerMsg,
        mimetype: innerMsg.mimetype || '',
        text: extractTextFromMessage(quotedMsg),
        download: async () => {
            const mediaType = (typeKey || 'imageMessage').replace('Message', '');
            const stream = await downloadContentFromMessage(innerMsg, mediaType);
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            return Buffer.concat(chunks);
        }
    };
}

function sms(socket, m) {
    if (!m || typeof m !== 'object') return null;

    const chatJid = m.key?.remoteJid || '';
    const isGroup = chatJid.endsWith('@g.us');
    const fromMe = Boolean(m.key?.fromMe);
    const senderJid = isGroup
        ? (m.key?.participant || '')
        : (fromMe && socket?.user?.id ? jidNormalizedUser(socket.user.id) : chatJid);

    const message = m.message || null;
    const mtype = message ? getContentType(message) : null;
    const body = extractTextFromMessage(message);
    const quoted = getQuotedInfo(message, chatJid);

    return {
        key: m.key,
        chat: chatJid,
        isGroup,
        sender: senderJid,
        fromMe,
        message,
        mtype,
        body,
        quoted,
        reply: async (text, options = {}) => {
            if (!chatJid) return null;
            if (typeof text === 'string') {
                return socket.sendMessage(chatJid, { text, ...options }, { quoted: m });
            }
            return socket.sendMessage(chatJid, { ...text, ...options }, { quoted: m });
        },
        react: async (emoji) => {
            if (!chatJid || !m.key) return;
            try {
                await socket.sendMessage(chatJid, {
                    react: { text: emoji, key: m.key }
                });
            } catch (_) {}
        }
    };
}

module.exports = { sms };
