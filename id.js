const crypto = require('crypto');

function generateSessionId(prefix = 'LOS_KING_XMD') {
    const cleanPrefix = String(prefix || 'LOS_KING_XMD')
        .replace(/[^A-Za-z0-9_-]/g, '_')
        .toUpperCase();
    const randomPart = crypto.randomBytes(6).toString('hex').toUpperCase();
    const timePart = Date.now().toString(36).toUpperCase();
    return `${cleanPrefix}~~~${timePart}_${randomPart}`;
}

function sanitizeNumber(number) {
    return String(number || '').replace(/[^0-9]/g, '');
}

function formatJid(number) {
    const clean = sanitizeNumber(number);
    return clean ? `${clean}@s.whatsapp.net` : '';
}

function parseJidNumber(jid) {
    if (!jid || typeof jid !== 'string') return '';
    return jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

module.exports = {
    generateSessionId,
    sanitizeNumber,
    formatJid,
    parseJidNumber
};
