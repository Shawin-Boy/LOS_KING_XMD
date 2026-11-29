const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const { exec } = require('child_process');
const router = express.Router();
const pino = require('pino');
const cheerio = require('cheerio');
const moment = require('moment-timezone');
const Jimp = require('jimp');
const crypto = require('crypto');
const axios = require('axios');

let sms = null;
try {
    ({ sms } = require('./lib/msg'));
} catch (_) {
    try {
        ({ sms } = require('./msg'));
    } catch (__) {
        sms = null;
    }
}

const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    getContentType,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    downloadContentFromMessage,
    proto,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    S_WHATSAPP_NET
} = require('@whiskeysockets/baileys');

const FIREBASE_URL = 'https://shavin-boy-default-rtdb.asia-southeast1.firebasedatabase.app';

const config = {
    BOT_NAME: 'LOS_KING_XMD',
    BOT_FOOTER: 'ᴘᴏᴡᴇʀᴇᴅ ʙʏ ʟᴏs-ᴋɪɴɢ-xᴍᴅ | © sʜᴀᴡɪɴ ʙᴏʏ',
    PREFIX: '.',
    MAX_RETRIES: 3,
    GROUP_INVITE_LINK: 'https://chat.whatsapp.com/EcdBBy3QirjBZy7B35BXc7?s=cl&p=a&iam=2',
    RCD_IMAGE_PATH: './media/1000558702.jpg',
    OTP_EXPIRY: 300000,
    OWNER_NUMBER: '94757010954'
};

const botSettings = {
    withoutPrefix: true,
    lang: 'si', // 'si' | 'en' | 'auto'
    autoLang: true,
    autoTyping: true,
    readReceipt: true,
    autoRecording: true,
    welcomeMsg: true,
    fallbackMsg: true,

    aiMode: true,
    temperature: 0.4,
    maxTokens: 400,
    memoryLimit: 8,
    memoryTtlMin: 60,

    accessMode: 'PUBLIC', // 'PUBLIC' | 'PRIVATE'
    privateChat: true,
    groupChat: false,
    rateLimitPerMin: 10,
    admins: ['94771234567', config.OWNER_NUMBER],
    blockedUsers: [],

    timezone: 'Asia/Colombo',
    humanHandover: true,
    handoverKeywords: ['agent', 'human'],
    mediaLimitMb: 5,
    logLevel: 'info'
};

const activeSockets = new Map();
const socketCreationTime = new Map();
const SESSION_BASE_PATH = './session';
const otpStore = new Map();
const userRateTracker = new Map();
const userChatMemory = new Map();

if (!fs.existsSync(SESSION_BASE_PATH)) {
    fs.mkdirSync(SESSION_BASE_PATH, { recursive: true });
}

function getImagePayload(imagePath) {
    if (!imagePath) return undefined;
    if (/^https?:\/\//i.test(imagePath)) {
        return { url: imagePath };
    }
    const resolvedPath = path.resolve(imagePath);
    if (fs.existsSync(resolvedPath)) {
        return fs.readFileSync(resolvedPath);
    }
    return undefined;
}

function extractInviteCode(inviteLink) {
    if (!inviteLink || typeof inviteLink !== 'string') return null;
    const match = inviteLink.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : null;
}

async function joinGroupFromConfig(socket, inviteLink) {
    const code = extractInviteCode(inviteLink);
    if (!code) return;
    try {
        await socket.groupAcceptInvite(code);
        console.log(`✅ Joined group with invite code: ${code}`);
    } catch (error) {
        console.warn(`⚠️ Could not auto-join group (${code}):`, error.message || error);
    }
}

function formatMessage(title, content, footer) {
    return `*${title}*\n\n${content}\n\n> *${footer}*`;
}

function generateOTP() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function getSriLankaTimestamp() {
    const tz = moment.tz.zone(botSettings.timezone) ? botSettings.timezone : 'Asia/Colombo';
    return moment().tz(tz).format('YYYY-MM-DD HH:mm:ss');
}

function getUptimeFormatted(number) {
    const startTime = socketCreationTime.get(number) || Date.now();
    const uptimeSec = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
    const days = Math.floor(uptimeSec / 86400);
    const hours = Math.floor((uptimeSec % 86400) / 3600);
    const minutes = Math.floor((uptimeSec % 3600) / 60);
    const seconds = Math.floor(uptimeSec % 60);
    if (days > 0) {
        return `${days}d ${hours}h ${minutes}m ${seconds}s`;
    }
    return `${hours}h ${minutes}m ${seconds}s`;
}

function isUserBlocked(jid) {
    const clean = (jid || '').replace(/[^0-9]/g, '');
    return clean ? botSettings.blockedUsers.includes(clean) : false;
}

function isWithinRateLimit(jid) {
    const clean = (jid || '').replace(/[^0-9]/g, '');
    if (!clean) return true;
    const now = Date.now();
    const windowMs = 60 * 1000;
    const list = (userRateTracker.get(clean) || []).filter(ts => now - ts < windowMs);
    if (list.length >= botSettings.rateLimitPerMin) {
        userRateTracker.set(clean, list);
        return false;
    }
    list.push(now);
    userRateTracker.set(clean, list);
    return true;
}

function pushUserMemory(jid, role, content) {
    const clean = (jid || '').replace(/[^0-9]/g, '');
    if (!clean || !content) return;
    const now = Date.now();
    const ttlMs = botSettings.memoryTtlMin * 60 * 1000;
    const current = (userChatMemory.get(clean) || []).filter(item => now - item.ts < ttlMs);
    current.push({ role, content: String(content).slice(0, 600), ts: now });
    while (current.length > botSettings.memoryLimit) {
        current.shift();
    }
    userChatMemory.set(clean, current);
}

function clearUserMemory(jid) {
    const clean = (jid || '').replace(/[^0-9]/g, '');
    if (clean) userChatMemory.delete(clean);
}

function formatBotSettingsDisplay() {
    const langLabel = botSettings.lang === 'si'
        ? 'සිංහල'
        : botSettings.lang === 'en'
            ? 'English'
            : 'Auto';

    return `⚙️ *BOT SETTINGS*
━━━━━━━━━━━━━━━━━━━━

*2. හැසිරීම සහ පිළිතුරු (Behavior)*
• Prefix: \`${config.PREFIX}\` (Without Prefix: ${botSettings.withoutPrefix ? 'ON' : 'OFF'})
• Language: ${langLabel} (Auto: ${botSettings.autoLang ? 'ON' : 'OFF'})
• Typing / Read Receipt: ${botSettings.autoTyping ? 'ON' : 'OFF'} / ${botSettings.readReceipt ? 'ON' : 'OFF'}
• Welcome Msg: ${botSettings.welcomeMsg ? 'සක්‍රියයි (Active)' : 'අක්‍රියයි (Inactive)'}
• Fallback Msg: ${botSettings.fallbackMsg ? 'සක්‍රියයි (Active)' : 'අක්‍රියයි (Inactive)'}

*3. AI සැකසුම් (AI & LLM)*
• AI Mode: ${botSettings.aiMode ? 'ON' : 'OFF'}
• Temperature: \`${botSettings.temperature}\`
• Max Tokens: \`${botSettings.maxTokens}\`
• Memory: Last \`${botSettings.memoryLimit}\` messages (TTL: ${botSettings.memoryTtlMin}m)
• Reset Cmd: \`/reset\`, \`.reset\`

*4. ආරක්ෂාව සහ සීමා (Security & Limits)*
• Access Mode: \`${botSettings.accessMode}\`
• Private Chat: ${botSettings.privateChat ? 'ON' : 'OFF'} | Group Chat: ${botSettings.groupChat ? 'ON' : 'OFF'}
• Rate Limit: \`${botSettings.rateLimitPerMin}\` msgs / min
• Admins: \`${botSettings.admins.join(', ')}\`
• Blocked Users: \`${botSettings.blockedUsers.length}\`

*5. ක්‍රියාකාරී සැකසුම් (Operations)*
• Timezone: \`${botSettings.timezone}\`
• Human Handover: ${botSettings.humanHandover ? 'ON' : 'OFF'} (\`${botSettings.handoverKeywords.join('`, `')}\`)
• Media Limit: \`${botSettings.mediaLimitMb} MB\`
• Log Level: \`${botSettings.logLevel}\`

━━━━━━━━━━━━━━━━━━━━
💡 *වෙනස් කිරීමට:*
\`.set lang si|en|auto\`
\`.set temp 0.4\`
\`.set group on|off\`
\`.set ratelimit 10\``;
}

function extractBodyText(rawMsg) {
    if (!rawMsg || typeof rawMsg !== 'object') return '';
    const m = rawMsg.message;
    if (!m) return '';
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.buttonsResponseMessage?.selectedButtonId ||
        m.templateButtonReplyMessage?.selectedId ||
        m.listResponseMessage?.singleSelectReply?.selectedRowId ||
        ''
    );
}

function buildFallbackMessageObject(socket, rawMsg) {
    const chatJid = rawMsg?.key?.remoteJid || '';
    const senderJid = rawMsg?.key?.participant || (rawMsg?.key?.fromMe && socket?.user?.id ? jidNormalizedUser(socket.user.id) : chatJid);
    const bodyText = extractBodyText(rawMsg);
    const quotedContext = rawMsg?.message?.extendedTextMessage?.contextInfo || {};

    return {
        key: rawMsg.key,
        chat: chatJid,
        sender: senderJid,
        fromMe: Boolean(rawMsg?.key?.fromMe),
        message: rawMsg.message,
        body: bodyText,
        quoted: quotedContext.quotedMessage ? {
            key: {
                remoteJid: chatJid,
                id: quotedContext.stanzaId,
                participant: quotedContext.participant
            },
            message: quotedContext.quotedMessage,
            msg: Object.values(quotedContext.quotedMessage)[0] || {},
            mimetype: Object.values(quotedContext.quotedMessage)[0]?.mimetype || '',
            download: async () => {
                const msgContent = Object.values(quotedContext.quotedMessage)[0];
                if (!msgContent) throw new Error('No quoted media');
                const typeKey = Object.keys(quotedContext.quotedMessage)[0]?.replace('Message', '') || 'image';
                const stream = await downloadContentFromMessage(msgContent, typeKey);
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(chunk);
                }
                return Buffer.concat(chunks);
            }
        } : null,
        reply: async (text) => {
            if (!chatJid) return;
            return socket.sendMessage(chatJid, { text: String(text) }, { quoted: rawMsg });
        },
        react: async (emoji) => {
            if (!chatJid || !rawMsg?.key) return;
            try {
                await socket.sendMessage(chatJid, {
                    react: { text: emoji, key: rawMsg.key }
                });
            } catch (_) {}
        }
    };
}

function wrapMessage(socket, rawMsg) {
    if (typeof sms === 'function') {
        try {
            const parsed = sms(socket, rawMsg);
            if (parsed && parsed.message) {
                if (typeof parsed.reply !== 'function') {
                    parsed.reply = async (text) => socket.sendMessage(parsed.chat, { text: String(text) }, { quoted: rawMsg });
                }
                if (typeof parsed.react !== 'function') {
                    parsed.react = async (emoji) => {
                        try {
                            await socket.sendMessage(parsed.chat, { react: { text: emoji, key: rawMsg.key } });
                        } catch (_) {}
                    };
                }
                if (!parsed.body) {
                    parsed.body = extractBodyText(rawMsg);
                }
                return parsed;
            }
        } catch (_) {}
    }
    return buildFallbackMessageObject(socket, rawMsg);
}

async function cleanDuplicateFiles(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await axios.get(`${FIREBASE_URL}/session.json`, { timeout: 15000 });
        if (!data) return;

        const sessionKeys = Object.keys(data).filter(
            key => key.startsWith(`empire_${sanitizedNumber}_`) && key.endsWith('.json')
        ).sort((a, b) => {
            const timeA = parseInt(a.match(/empire_\d+_(\d+)\.json/)?.[1] || 0);
            const timeB = parseInt(b.match(/empire_\d+_(\d+)\.json/)?.[1] || 0);
            return timeB - timeA;
        });

        if (sessionKeys.length > 1) {
            for (let i = 1; i < sessionKeys.length; i++) {
                await axios.delete(`${FIREBASE_URL}/session/${sessionKeys[i].replace('.json', '')}.json`);
            }
        }
    } catch (error) {
        if (botSettings.logLevel === 'debug') {
            console.error(`Failed to clean duplicate files for ${number}:`, error.message);
        }
    }
}

async function sendOTP(socket, number, otp) {
    const userJid = jidNormalizedUser(socket.user.id);
    const message = formatMessage(
        '🔐 OTP VERIFICATION',
        `Your OTP for config update is: *${otp}*\nThis OTP will expire in 5 minutes.`,
        config.BOT_FOOTER
    );
    await socket.sendMessage(userJid, { text: message });
}

async function handleMessageRevocation(socket, number) {
    socket.ev.on('messages.delete', async ({ keys }) => {
        if (!keys || keys.length === 0) return;
        const messageKey = keys[0];
        const userJid = jidNormalizedUser(socket.user.id);
        const deletionTime = getSriLankaTimestamp();
        const message = formatMessage(
            '🗑️ MESSAGE DELETED',
            `A message was deleted from your chat.\n📋 From: ${messageKey.remoteJid}\n🍁 Deletion Time: ${deletionTime}`,
            config.BOT_FOOTER
        );
        try {
            const imagePayload = getImagePayload(config.RCD_IMAGE_PATH);
            if (imagePayload) {
                await socket.sendMessage(userJid, { image: imagePayload, caption: message });
            } else {
                await socket.sendMessage(userJid, { text: message });
            }
        } catch (error) {
            console.error('Failed to send deletion notification:', error.message);
        }
    });
}

async function fetchAiReply(prompt, mode = 'normal', senderJid = '') {
    const langInstruction = botSettings.lang === 'si'
        ? 'Respond clearly in Sinhala. '
        : botSettings.lang === 'en'
            ? 'Respond clearly in English. '
            : 'Reply in the same language as the user (Sinhala or English). ';

    const prefixMap = {
        short: 'Reply shortly and directly: ',
        code: 'Provide clean, well-commented code and brief explanation for: ',
        translate: 'Translate accurately (detect language or translate to Sinhala/English clearly): ',
        explain: 'Explain clearly step by step: ',
        normal: ''
    };

    const memClean = (senderJid || '').replace(/[^0-9]/g, '');
    const historyList = memClean ? (userChatMemory.get(memClean) || []) : [];
    const historySnippet = historyList.length > 0
        ? `\nRecent context:\n${historyList.map(h => `${h.role}: ${h.content}`).join('\n')}\n`
        : '';

    const finalPrompt = `${langInstruction}${prefixMap[mode] || ''}${historySnippet}User: ${prompt}`.slice(0, botSettings.maxTokens * 5);
    const encodedPrompt = encodeURIComponent(finalPrompt);

    try {
        const response = await axios.get(`https://text.pollinations.ai/${encodedPrompt}`, { timeout: 25000 });
        const text = typeof response.data === 'string'
            ? response.data.trim()
            : (response.data?.reply || response.data?.response || response.data?.result || '').toString().trim();
        if (text) {
            if (memClean) {
                pushUserMemory(memClean, 'user', prompt);
                pushUserMemory(memClean, 'assistant', text);
            }
            return text;
        }
    } catch (err) {
        console.warn(`AI request failed:`, err.message);
    }
    return null;
}

function extractMediaFromApiResponse(payload, type = 'audio') {
    if (!payload) return null;
    const data = payload.data || payload.result || payload;

    if (typeof data === 'string' && /^https?:\/\//i.test(data)) {
        return { url: data, title: 'Media' };
    }

    const title = data?.title || payload?.title || data?.desc || 'Media';
    const candidates = type === 'audio'
        ? [data?.audio, data?.mp3, data?.download, data?.url, data?.link, data?.music]
        : [data?.video, data?.mp4, data?.play, data?.hdplay, data?.download, data?.url, data?.link];

    for (const candidate of candidates) {
        if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) {
            return { url: candidate, title };
        }
        if (Array.isArray(candidate)) {
            const found = candidate.find(item => typeof item === 'string' && /^https?:\/\//i.test(item))
                || candidate.find(item => item && typeof item.url === 'string' && /^https?:\/\//i.test(item.url));
            if (found) {
                return { url: typeof found === 'string' ? found : found.url, title };
            }
        }
    }
    return null;
}

async function fetchMediaByQuery(query, type = 'song') {
    const encoded = encodeURIComponent(query);
    const endpoints = type === 'song'
        ? [
            `https://api.siputzx.my.id/api/d/ytmp3?url=${encoded}`,
            `https://api.davidcyriltech.my.id/download/ytmp3?url=${encoded}`
        ]
        : type === 'video'
            ? [
                `https://api.siputzx.my.id/api/d/ytmp4?url=${encoded}`,
                `https://api.davidcyriltech.my.id/download/ytmp4?url=${encoded}`
            ]
            : type === 'fb'
                ? [
                    `https://api.siputzx.my.id/api/d/fbdl?url=${encoded}`,
                    `https://api.davidcyriltech.my.id/download/fb?url=${encoded}`
                ]
                : type === 'insta'
                    ? [
                        `https://api.siputzx.my.id/api/d/igdl?url=${encoded}`,
                        `https://api.davidcyriltech.my.id/download/ig?url=${encoded}`
                    ]
                    : [
                        `https://www.tikwm.com/api/?url=${encoded}`,
                        `https://api.siputzx.my.id/api/d/tiktok?url=${encoded}`
                    ];

    const mediaKind = type === 'song' ? 'audio' : 'video';
    for (const endpoint of endpoints) {
        try {
            const res = await axios.get(endpoint, { timeout: 25000 });
            const extracted = extractMediaFromApiResponse(res.data, mediaKind);
            if (extracted?.url) return extracted;
        } catch (_) {}
    }
    return null;
}

function resolveTargetJid(m, argsText) {
    const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
    if (Array.isArray(mentioned) && mentioned.length > 0) {
        return mentioned[0];
    }
    const quotedParticipant = m.message?.extendedTextMessage?.contextInfo?.participant;
    if (quotedParticipant) {
        return quotedParticipant;
    }
    const digits = (argsText || '').replace(/[^0-9]/g, '');
    if (digits.length >= 7) {
        return `${digits}@s.whatsapp.net`;
    }
    return m.chat;
}

function safeMathEval(expr) {
    const cleaned = (expr || '').replace(/[^0-9+\-*/().%\s]/g, '').trim();
    if (!cleaned) return null;
    try {
        const result = Function(`"use strict"; return (${cleaned});`)();
        if (typeof result === 'number' && Number.isFinite(result)) {
            return String(result);
        }
    } catch (_) {
        return null;
    }
    return null;
}

const SAFE_COMMANDS = [
    // Main & Settings Menu
    'menu', 'menu2', 'help', 'alive', 'live', 'ping', 'ping2', 'repo', 'system',
    'version', 'uptime', 'restart', 'support', 'owner', 'pair', 'bible',
    'biblelist', 'logomenu', 'logo', 'setting', 'settings', 'set', 'reset',
    // AI Menu
    'ai', 'gpt', 'gemini', 'venice', 'copilot', 'copilot2', 'openai', 'openai2',
    'aiimg', 'aiimg1', 'aiimg2', 'aiimg3', 'aianime', 'imgedit', 'topromt',
    // Convert Menu
    'attp', 'caption', 'brat', 'aivoice', 'binary', 'dbinary', 'base64', 'unbase64',
    'fetch', 'rcolor', 'readmore', 'sticker', 's', 'stake', 'stoimg', 'gsticker',
    'tiny', 'tourl', 'img2url', 'tts', 'tts2', 'tts3', 'toptt', 'tomp3', 'topdf',
    'translate', 'urlencode', 'urldecode',
    // Download Menu
    'apk', 'apk2', 'facebook', 'fb', 'fb2', 'gdrive', 'gdrive2', 'gitclone',
    'image', 'img', 'instagram', 'igvid', 'ig2', 'mediafire', 'mfire2',
    'mega', 'mega2', 'pinterest', 'pindl2', 'pins', 'pastpaper', 'pixeldrain',
    'ringtone', 'ring2', 'spotify', 'spotify2', 'tiktok', 'tt', 'tt2', 'tiks',
    'twitter', 'twitt2', 'downurl', 'movie', 'song', 'song1', 'song2',
    'video', 'video1', 'video2',
    // Fun Menu
    'emix', 'angry', 'confused', 'hot', 'happy', 'heart', 'moon', 'sad', 'shy',
    'nikal', 'hack', 'msg', 'sends', 'repeat', 'aura', '8ball', 'boy', 'girl',
    'coinflip', 'character', 'compliment', 'dare', 'emoji', 'fact', 'flip',
    'flirt', 'friend', 'joke', 'lovetest', 'pick', 'pickup', 'quote', 'rate',
    'roll', 'ship', 'shapar', 'truth',
    // Imagine Menu
    'awoo', 'dog', 'imgloli', 'maid', 'megumin', 'waifu', 'neko', 'anime',
    'anime1', 'anime2', 'anime3', 'anime4', 'anime5', 'animegirl', 'animegirl1',
    'animegirl2', 'animegirl3', 'animegirl4', 'animegirl5', 'imagine', 'imagine2',
    'imagine3', 'wallpaper', 'wallpaper2', 'randomwall', 'getimage', 'getvideo',
    'imgscan', 'remini', 'topixel', 'adedit', 'bluredit', 'greyedit', 'invertedit',
    'jailedit', 'jokedit', 'nokiaedit', 'wantededit', 'removebg', 'couplepp',
    'bonk', 'bully', 'blush', 'bite', 'cry', 'cuddle', 'cringe', 'dance',
    'glomp', 'hug', 'handhold', 'highfive', 'kill', 'kiss', 'lick', 'nom',
    'pat', 'poke', 'smug', 'slap', 'smile', 'marige', 'wave', 'wink', 'yeet',
    // Group Menu
    'requestlist', 'acceptall', 'rejectall', 'add', 'invite', 'admin', 'dismiss',
    'promote', 'demote', 'ginfo', 'gstates', 'gcstatus', 'hidetag', 'tagall',
    'join', 'kick', 'leave', 'glink', 'lock', 'unlock', 'mute', 'unmute',
    'newgc', 'out', 'multipoll', 'poll', 'getonline', 'opentime', 'closetime',
    'resetglink', 'tagadmins', 'upgdp', 'upgdesc', 'upgname',
    // Owner Menu
    'prefix', 'setname', 'setprefix', 'setowner', 'setfooter', 'setimg', 'setgroup',
    'autotyping', 'autorecording', 'getdp', 'getpp', 'update', 'clearchats',
    'delete', 'getbio', 'setonline', 'setmyname', 'updatebio', 'jid', 'jid2',
    'gjid', 'forward', 'fwd2', 'send', 'person',
    // Other Menu
    'date', 'count', 'countx', 'calculate', 'calc', 'createapi', 'get', 'gpass',
    'sss', 'timenow', 'timezone', 'tz',
    // Search Menu
    'app', 'check', 'cid', 'cjid', 'country', 'chinfo', 'currency', 'define',
    'fancy', 'getnumber', 'githubstalk', 'lyrics', 'npm', 'news', 'news1',
    'news2', 'mvdetail', 'praytime', 'ssweb', 'srepo', 'stickers', 'ttstalk',
    'twtstalk', 'tempnumber', 'tempmail', 'vcc', 'yts', 'ytpost', 'ytstalk',
    'webinfo', 'weather', 'wikipedia'
];

function buildCategorizedMenu(number) {
    const p = config.PREFIX;
    return `╭━〔 *${config.BOT_NAME}* 〕━··๏
┃★╭──────────────
┃★│ 👑 Owner : *SHAWIN BOY*
┃★│ ⚙️ Mode : *[${botSettings.accessMode.toLowerCase()}]*
┃★│ 🔣 Prefix : *[${p}]*
┃★│ 🚀 Platform : *Node.js*
┃★│ 🏷️ Version : *2.0.0 Bᴇᴛᴀ*
┃★│ 📚 Commands : *${SAFE_COMMANDS.length}*
┃★│ ⏱️ Uptime: *${getUptimeFormatted(number)}*
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷
╭━━〔 *📜 MENU LIST* 〕━━┈⊷
┃◈╭─────────────·๏
┃◈│ ➊ 🤖 *Ai Menu*
┃◈│ ➋ 🔄 *Convert Menu*
┃◈│ ➌ 📥 *Download Menu*
┃◈│ ➍ 😄 *Fun Menu*
┃◈│ ➎ 👥 *Group Menu*
┃◈│ ➏ 🖼️ *Imagine Menu*
┃◈│ ➐ 🏠 *Main Menu*
┃◈│ ➑ 📌 *Other Menu*
┃◈│ ➒ 👑 *Owner Menu*
┃◈│ ➓ 🔍 *Search Menu*
┃◈╰───────────┈⊷
╰──────────────┈⊷

╭━━━〔 *🤖 Ai Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • ai • gpt • gemini • venice
┃★│ • copilot • copilot2 • openai • openai2
┃★│ • aiimg • aiimg1 • aiimg2 • aiimg3
┃★│ • aianime • imgedit • topromt
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 🔄 *Convert Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • attp • caption • brat • aivoice
┃★│ • binary • dbinary • base64 • unbase64
┃★│ • fetch • rcolor • readmore • sticker
┃★│ • stake • stoimg • gsticker • tiny
┃★│ • tourl • img2url • tts • tts2 • tts3
┃★│ • toptt • tomp3 • topdf • translate
┃★│ • urlencode • urldecode
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 📥 *Download Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • apk • apk2 • facebook • fb2
┃★│ • gdrive • gdrive2 • gitclone • image
┃★│ • img • instagram • igvid • ig2
┃★│ • mediafire • mfire2 • mega • mega2
┃★│ • pinterest • pindl2 • pins • pastpaper
┃★│ • pixeldrain • ringtone • ring2 • spotify
┃★│ • spotify2 • tiktok • tt2 • tiks
┃★│ • twitter • twitt2 • downurl • movie
┃★│ • song • song1 • song2
┃★│ • video • video1 • video2
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 😄 *Fun Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • emix • angry • confused • hot
┃★│ • happy • heart • moon • sad • shy
┃★│ • nikal • hack • msg • sends • repeat
┃★│ • aura • 8ball • boy • girl • coinflip
┃★│ • character • compliment • dare • emoji
┃★│ • fact • flip • flirt • friend • joke
┃★│ • lovetest • pick • pickup • quote
┃★│ • rate • roll • ship • shapar • truth
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 🏠 *Main Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • alive • live • menu • menu2
┃★│ • ping • ping2 • repo • system
┃★│ • version • uptime • restart • support
┃★│ • owner • pair • bible • biblelist
┃★│ • logomenu • logo • setting
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 🖼️ *Imagine Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • awoo • dog • imgloli • maid • megumin
┃★│ • waifu • neko • anime • anime1..5
┃★│ • animegirl • animegirl1..5
┃★│ • imagine • imagine2 • imagine3
┃★│ • wallpaper • wallpaper2 • randomwall
┃★│ • getimage • getvideo • imgscan • remini
┃★│ • topixel • adedit • bluredit • greyedit
┃★│ • invertedit • jailedit • jokedit • nokiaedit
┃★│ • wantededit • removebg • couplepp
┃★│ • bonk • bully • blush • bite • cry
┃★│ • cuddle • cringe • dance • glomp • hug
┃★│ • handhold • highfive • kill • kiss • lick
┃★│ • nom • pat • poke • smug • slap • smile
┃★│ • marige • wave • wink • yeet
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 👥 *Group Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • requestlist • acceptall • rejectall
┃★│ • add • invite • admin • dismiss
┃★│ • promote • demote • ginfo • gstates
┃★│ • gcstatus • hidetag • tagall • join
┃★│ • kick • leave • glink • lock • unlock
┃★│ • mute • unmute • newgc • out • multipoll
┃★│ • poll • getonline • opentime • closetime
┃★│ • resetglink • tagadmins • upgdp
┃★│ • upgdesc • upgname
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 👑 *Owner Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • prefix • setname • setprefix • setowner
┃★│ • setfooter • setimg • setgroup
┃★│ • autotyping • autorecording • getdp • getpp
┃★│ • update • clearchats • delete • getbio
┃★│ • setonline • setmyname • updatebio
┃★│ • jid • jid2 • gjid • forward • fwd2
┃★│ • send • person • settings
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 📌 *Other Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • date • count • countx • calculate
┃★│ • createapi • get • gpass • sss
┃★│ • timenow • timezone
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷

╭━━━〔 🔍 *Search Menu* 〕━━━┈⊷
┃★╭──────────────
┃★│ • app • check • cid • cjid • country
┃★│ • chinfo • currency • define • fancy
┃★│ • getnumber • githubstalk • lyrics • npm
┃★│ • news • news1 • news2 • mvdetail
┃★│ • praytime • ssweb • srepo • stickers
┃★│ • ttstalk • twtstalk • tempnumber • tempmail
┃★│ • vcc • yts • ytpost • ytstalk • webinfo
┃★│ • weather • wikipedia
┃★╰──────────────
╰━━━━━━━━━━━━━━┈⊷
> *${config.BOT_FOOTER}*`;
}

async function handleSafeCommand(socket, number, m, command, argsText) {
    const p = config.PREFIX;
    const isGroup = m.chat.endsWith('@g.us');

    if (['menu', 'menu2', 'help'].includes(command)) {
        await m.react('📜');
        const menuText = buildCategorizedMenu(number);
        const imagePayload = getImagePayload(config.RCD_IMAGE_PATH);
        if (imagePayload) {
            await socket.sendMessage(m.chat, { image: imagePayload, caption: menuText }, { quoted: m });
        } else {
            await m.reply(menuText);
        }
        return;
    }

    if (['alive', 'live'].includes(command)) {
        await m.react('⚡');
        const aliveText = formatMessage(
            `⚡ ${config.BOT_NAME} IS ALIVE`,
            `🟢 *Status:* Online & Active\n👑 *Owner:* SHAWIN BOY\n📚 *Commands:* ${SAFE_COMMANDS.length}\n⏱️ *Uptime:* ${getUptimeFormatted(number)}\n🕒 *Time:* ${getSriLankaTimestamp()}`,
            config.BOT_FOOTER
        );
        const imagePayload = getImagePayload(config.RCD_IMAGE_PATH);
        if (imagePayload) {
            await socket.sendMessage(m.chat, { image: imagePayload, caption: aliveText }, { quoted: m });
        } else {
            await m.reply(aliveText);
        }
        return;
    }

    if (['ping', 'ping2'].includes(command)) {
        const start = Date.now();
        await m.react('🏓');
        await m.reply(formatMessage('🏓 PONG!', `⚡ *Speed:* ${Date.now() - start}ms\n⏱️ *Uptime:* ${getUptimeFormatted(number)}`, config.BOT_FOOTER));
        return;
    }

    if (['uptime', 'system', 'version'].includes(command)) {
        const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
        await m.reply(formatMessage(
            `🖥️ ${config.BOT_NAME} SYSTEM`,
            `• *Version:* 2.0.0 Beta\n• *Uptime:* ${getUptimeFormatted(number)}\n• *RAM:* ${memMb} MB\n• *Node:* ${process.version}`,
            config.BOT_FOOTER
        ));
        return;
    }

    if (command === 'owner') {
        await m.reply(formatMessage('👑 OWNER', `• *Name:* SHAWIN BOY\n• *Number:* ${config.OWNER_NUMBER}`, config.BOT_FOOTER));
        return;
    }

    if (command === 'prefix') {
        await m.reply(formatMessage('🔣 PREFIX', `Current Prefix: *[ ${p} ]*`, config.BOT_FOOTER));
        return;
    }

    if (['setting', 'settings'].includes(command)) {
        await m.reply(formatBotSettingsDisplay());
        return;
    }

    if (command === 'reset') {
        clearUserMemory(m.sender || m.chat);
        await m.reply(formatMessage('🔄 MEMORY RESET', 'ඔබේ AI memory එක reset කරන ලදී.', config.BOT_FOOTER));
        return;
    }

    if (command === 'set') {
        const setParts = (argsText || '').trim().split(/\s+/);
        const subKey = (setParts[0] || '').toLowerCase();
        const subVal = (setParts[1] || '').toLowerCase();

        if (!subKey || !subVal) {
            await m.reply(formatBotSettingsDisplay());
            return;
        }

        if (subKey === 'lang' && ['si', 'en', 'auto'].includes(subVal)) {
            botSettings.lang = subVal;
            botSettings.autoLang = subVal === 'auto';
            await m.reply(formatMessage('✅ SET LANG', `Language updated to: *${subVal}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'temp') {
            const tempNum = Number(subVal);
            if (Number.isNaN(tempNum) || tempNum < 0 || tempNum > 2) {
                await m.reply(formatMessage('⚠️ TEMP ERROR', 'Temperature must be between `0` and `2` (e.g., `.set temp 0.4`).', config.BOT_FOOTER));
                return;
            }
            botSettings.temperature = tempNum;
            await m.reply(formatMessage('✅ SET TEMP', `AI Temperature updated to: \`${tempNum}\``, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'group' && ['on', 'off'].includes(subVal)) {
            botSettings.groupChat = subVal === 'on';
            await m.reply(formatMessage('✅ SET GROUP', `Group Chat is now: *${botSettings.groupChat ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'private' && ['on', 'off'].includes(subVal)) {
            botSettings.privateChat = subVal === 'on';
            await m.reply(formatMessage('✅ SET PRIVATE', `Private Chat is now: *${botSettings.privateChat ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'ratelimit') {
            const limitNum = parseInt(subVal, 10);
            if (Number.isNaN(limitNum) || limitNum < 1 || limitNum > 120) {
                await m.reply(formatMessage('⚠️ RATE LIMIT ERROR', 'Rate limit must be between `1` and `120` (e.g., `.set ratelimit 10`).', config.BOT_FOOTER));
                return;
            }
            botSettings.rateLimitPerMin = limitNum;
            await m.reply(formatMessage('✅ SET RATELIMIT', `Rate Limit updated to: \`${limitNum}\` msgs / min`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'mode' && ['public', 'private'].includes(subVal)) {
            botSettings.accessMode = subVal.toUpperCase();
            await m.reply(formatMessage('✅ SET MODE', `Access Mode updated to: \`${botSettings.accessMode}\``, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'ai' && ['on', 'off'].includes(subVal)) {
            botSettings.aiMode = subVal === 'on';
            await m.reply(formatMessage('✅ SET AI', `AI Mode is now: *${botSettings.aiMode ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'handover' && ['on', 'off'].includes(subVal)) {
            botSettings.humanHandover = subVal === 'on';
            await m.reply(formatMessage('✅ SET HANDOVER', `Human Handover is now: *${botSettings.humanHandover ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'welcome' && ['on', 'off'].includes(subVal)) {
            botSettings.welcomeMsg = subVal === 'on';
            await m.reply(formatMessage('✅ SET WELCOME', `Welcome Msg is now: *${botSettings.welcomeMsg ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'fallback' && ['on', 'off'].includes(subVal)) {
            botSettings.fallbackMsg = subVal === 'on';
            await m.reply(formatMessage('✅ SET FALLBACK', `Fallback Msg is now: *${botSettings.fallbackMsg ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
            return;
        }

        if (subKey === 'loglevel' && ['debug', 'info', 'warn', 'error'].includes(subVal)) {
            botSettings.logLevel = subVal;
            await m.reply(formatMessage('✅ SET LOG LEVEL', `Log Level updated to: \`${subVal}\``, config.BOT_FOOTER));
            return;
        }

        await m.reply(formatMessage('⚠️ UNKNOWN SETTING', `Supported: \`lang\`, \`temp\`, \`group\`, \`private\`, \`ratelimit\`, \`mode\`, \`ai\`, \`handover\`, \`welcome\`, \`fallback\`, \`loglevel\`.`, config.BOT_FOOTER));
        return;
    }

    if (command === 'setname' && argsText) {
        config.BOT_NAME = argsText.trim();
        await m.reply(formatMessage('✅ UPDATED', `Bot Name: *${config.BOT_NAME}*`, config.BOT_FOOTER));
        return;
    }

    if (command === 'setprefix' && argsText) {
        config.PREFIX = argsText.trim().slice(0, 3);
        await m.reply(formatMessage('✅ UPDATED', `Prefix: *[ ${config.PREFIX} ]*`, config.BOT_FOOTER));
        return;
    }

    if (command === 'setowner' && argsText) {
        config.OWNER_NUMBER = argsText.replace(/[^0-9]/g, '');
        await m.reply(formatMessage('✅ UPDATED', `Owner Number: *${config.OWNER_NUMBER}*`, config.BOT_FOOTER));
        return;
    }

    if (command === 'setfooter' && argsText) {
        config.BOT_FOOTER = argsText.trim();
        await m.reply(formatMessage('✅ UPDATED', `Footer updated!`, config.BOT_FOOTER));
        return;
    }

    if (command === 'setimg' && /^https?:\/\//i.test(argsText)) {
        config.RCD_IMAGE_PATH = argsText.trim();
        await m.reply(formatMessage('✅ UPDATED', `Image URL updated!`, config.BOT_FOOTER));
        return;
    }

    if (command === 'setgroup' && argsText) {
        config.GROUP_INVITE_LINK = argsText.trim();
        await m.reply(formatMessage('✅ UPDATED', `Group Link updated!`, config.BOT_FOOTER));
        return;
    }

    if (command === 'autotyping') {
        botSettings.autoTyping = argsText.toLowerCase() !== 'off';
        await m.reply(formatMessage('⌨️ AUTO TYPING', `Auto Typing is now *${botSettings.autoTyping ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
        return;
    }

    if (command === 'autorecording') {
        botSettings.autoRecording = argsText.toLowerCase() !== 'off';
        await m.reply(formatMessage('🎙️ AUTO RECORDING', `Auto Recording is now *${botSettings.autoRecording ? 'ON' : 'OFF'}*`, config.BOT_FOOTER));
        return;
    }

    if (['ai', 'gpt', 'gemini', 'venice', 'copilot', 'copilot2', 'openai', 'openai2', 'topromt', 'bible', 'biblelist'].includes(command)) {
        if (!botSettings.aiMode) {
            await m.reply(formatMessage('🤖 AI MODE OFF', 'AI Mode is currently OFF. Use `.set ai on` to enable.', config.BOT_FOOTER));
            return;
        }
        if (!argsText) {
            await m.reply(formatMessage(`🤖 ${command.toUpperCase()}`, `Example: *${p}${command}* Explain artificial intelligence`, config.BOT_FOOTER));
            return;
        }
        await m.react('🤖');
        const reply = await fetchAiReply(argsText, command === 'topromt' ? 'code' : 'normal', m.sender || m.chat);
        await m.reply(formatMessage(`🤖 ${command.toUpperCase()}`, reply || 'Unable to generate response right now.', config.BOT_FOOTER));
        return;
    }

    if (['aiimg', 'aiimg1', 'aiimg2', 'aiimg3', 'aianime', 'imagine', 'imagine2', 'imagine3', 'logo', 'logomenu', 'wallpaper', 'wallpaper2', 'randomwall', 'image', 'img', 'getimage'].includes(command)) {
        const prompt = argsText || (command.includes('anime') ? 'cool anime warrior neon lighting' : 'futuristic cyberpunk city 4k');
        await m.react('🖼️');
        const imgUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}`;
        await socket.sendMessage(m.chat, {
            image: { url: imgUrl },
            caption: formatMessage(`🖼️ ${command.toUpperCase()}`, `📌 *Prompt:* ${prompt}`, config.BOT_FOOTER)
        }, { quoted: m });
        return;
    }

    if (['waifu', 'neko', 'megumin', 'awoo', 'bonk', 'bully', 'blush', 'bite', 'cry', 'cuddle', 'cringe', 'dance', 'glomp', 'hug', 'handhold', 'highfive', 'kill', 'kiss', 'lick', 'nom', 'pat', 'poke', 'smug', 'slap', 'smile', 'wave', 'wink', 'yeet'].includes(command)) {
        await m.react('✨');
        try {
            const res = await axios.get(`https://api.waifu.pics/sfw/${command}`, { timeout: 15000 });
            if (res.data?.url) {
                await socket.sendMessage(m.chat, {
                    image: { url: res.data.url },
                    caption: formatMessage(`✨ ${command.toUpperCase()}`, `Requested by @${(m.sender || '').split('@')[0]}`, config.BOT_FOOTER),
                    mentions: m.sender ? [m.sender] : []
                }, { quoted: m });
                return;
            }
        } catch (_) {}
        await m.reply(formatMessage('⚠️ IMAGE ERROR', 'Could not fetch anime media right now.', config.BOT_FOOTER));
        return;
    }

    if (['sticker', 's', 'stake', 'gsticker'].includes(command)) {
        const quoted = m.quoted ? m.quoted : m;
        const mime = (quoted.msg || quoted).mimetype || '';
        if (!/image/.test(mime)) {
            await m.reply(formatMessage('🎨 STICKER', `Reply to an image with *${p}${command}*`, config.BOT_FOOTER));
            return;
        }
        await m.react('🎨');
        try {
            const mediaBuffer = await quoted.download();
            await socket.sendMessage(m.chat, { sticker: mediaBuffer }, { quoted: m });
        } catch (_) {
            await m.reply(formatMessage('⚠️ STICKER ERROR', 'Could not convert image to sticker.', config.BOT_FOOTER));
        }
        return;
    }

    if (['tts', 'tts2', 'tts3', 'aivoice', 'toptt'].includes(command)) {
        if (!argsText) {
            await m.reply(formatMessage('🗣️ TEXT TO SPEECH', `Example: *${p}${command}* Hello Sri Lanka`, config.BOT_FOOTER));
            return;
        }
        await m.react('🗣️');
        const langCode = botSettings.lang === 'si' ? 'si' : 'en';
        const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(argsText.slice(0, 200))}&tl=${langCode}&client=tw-ob`;
        await socket.sendMessage(m.chat, { audio: { url: ttsUrl }, mimetype: 'audio/mpeg', ptt: true }, { quoted: m });
        return;
    }

    if (command === 'binary' && argsText) {
        await m.reply(formatMessage('0️⃣1️⃣ BINARY', argsText.split('').map(c => c.charCodeAt(0).toString(2).padStart(8, '0')).join(' '), config.BOT_FOOTER));
        return;
    }

    if (command === 'dbinary' && argsText) {
        const text = argsText.split(/\s+/).map(b => String.fromCharCode(parseInt(b, 2))).join('');
        await m.reply(formatMessage('🔤 DECODED BINARY', text, config.BOT_FOOTER));
        return;
    }

    if (command === 'base64' && argsText) {
        await m.reply(formatMessage('🔐 BASE64', Buffer.from(argsText).toString('base64'), config.BOT_FOOTER));
        return;
    }

    if (command === 'unbase64' && argsText) {
        await m.reply(formatMessage('🔓 UNBASE64', Buffer.from(argsText, 'base64').toString('utf8'), config.BOT_FOOTER));
        return;
    }

    if (command === 'urlencode' && argsText) {
        await m.reply(formatMessage('🌐 URL ENCODE', encodeURIComponent(argsText), config.BOT_FOOTER));
        return;
    }

    if (command === 'urldecode' && argsText) {
        await m.reply(formatMessage('🌐 URL DECODE', decodeURIComponent(argsText), config.BOT_FOOTER));
        return;
    }

    if (command === 'translate' && argsText) {
        await m.react('🌐');
        const out = await fetchAiReply(`Translate clearly:\n${argsText}`, 'translate', m.sender || m.chat);
        await m.reply(formatMessage('🌐 TRANSLATE', out || argsText, config.BOT_FOOTER));
        return;
    }

    if (command === 'tiny' && /^https?:\/\//i.test(argsText)) {
        try {
            const res = await axios.get(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(argsText)}`, { timeout: 15000 });
            await m.reply(formatMessage('🔗 TINY URL', String(res.data), config.BOT_FOOTER));
        } catch (_) {
            await m.reply(formatMessage('⚠️ ERROR', 'Could not shorten URL.', config.BOT_FOOTER));
        }
        return;
    }

    if (command === 'readmore' && argsText) {
        const [front, back] = argsText.split('|');
        const more = String.fromCharCode(8206).repeat(4001);
        await m.reply(`${front || 'Read more'}${more}\n${back || ''}`);
        return;
    }

    if (['song', 'song1', 'song2', 'spotify', 'spotify2'].includes(command)) {
        if (!argsText) {
            await m.reply(formatMessage('🎵 SONG DOWNLOADER', `Example: *${p}${command}* Shape of You`, config.BOT_FOOTER));
            return;
        }
        await m.react('🎵');
        const media = await fetchMediaByQuery(argsText, 'song');
        if (!media?.url) {
            await m.reply(formatMessage('⚠️ ERROR', 'Could not download audio right now.', config.BOT_FOOTER));
            return;
        }
        await socket.sendMessage(m.chat, { audio: { url: media.url }, mimetype: 'audio/mpeg' }, { quoted: m });
        return;
    }

    if (['video', 'video1', 'video2', 'facebook', 'fb', 'fb2', 'instagram', 'igvid', 'ig2', 'tiktok', 'tt', 'tt2', 'twitter', 'twitt2'].includes(command)) {
        if (!argsText) {
            await m.reply(formatMessage('🎬 VIDEO DOWNLOADER', `Example: *${p}${command}* <video link or name>`, config.BOT_FOOTER));
            return;
        }
        await m.react('🎬');
        const kind = command.startsWith('fb') || command === 'facebook' ? 'fb'
            : command.startsWith('ig') || command === 'instagram' ? 'insta'
                : command.startsWith('tt') || command === 'tiktok' ? 'tt' : 'video';
        const media = await fetchMediaByQuery(argsText, kind);
        if (!media?.url) {
            await m.reply(formatMessage('⚠️ ERROR', 'Could not download video right now.', config.BOT_FOOTER));
            return;
        }
        await socket.sendMessage(m.chat, { video: { url: media.url }, caption: formatMessage('🎬 DOWNLOADED', media.title, config.BOT_FOOTER) }, { quoted: m });
        return;
    }

    if (['joke', 'quote', 'fact', 'dare', 'truth', 'flirt', 'pickup', 'compliment', 'hack', 'aura', 'character', 'lovetest'].includes(command)) {
        await m.react('😄');
        const promptMap = {
            joke: 'Tell one short funny clean joke.',
            quote: 'Give one inspiring quote.',
            fact: 'Share one interesting mind-blowing fact.',
            dare: 'Give one fun safe dare challenge.',
            truth: 'Ask one interesting truth game question.',
            flirt: 'Give one sweet, polite pickup line.',
            pickup: 'Give one clever pickup line.',
            compliment: 'Give a warm genuine compliment.',
            hack: `Generate a funny fictional Hollywood-style hacking simulation status for ${argsText || 'Target'}.`,
            aura: `Rate the aura points (out of 10000) of ${argsText || 'this user'} with a funny 1-line reason.`,
            character: `Describe a fun fictional RPG character profile for ${argsText || 'this user'}.`,
            lovetest: `Give a fun compatibility percentage (1-100%) and 1-line message for ${argsText || 'two friends'}.`
        };
        const out = await fetchAiReply(promptMap[command], 'short', m.sender || m.chat);
        await m.reply(formatMessage(`😄 ${command.toUpperCase()}`, out || 'Have a great day!', config.BOT_FOOTER));
        return;
    }

    if (command === 'coinflip') {
        await m.reply(formatMessage('🪙 COINFLIP', Math.random() < 0.5 ? '*HEADS*' : '*TAILS*', config.BOT_FOOTER));
        return;
    }

    if (command === 'roll') {
        await m.reply(formatMessage('🎲 DICE', `You rolled: *${crypto.randomInt(1, 7)}*`, config.BOT_FOOTER));
        return;
    }

    if (command === '8ball') {
        const ans = ['Yes, definitely!', 'Ask again later.', 'Very likely.', 'Cannot predict now.', 'Without a doubt!'];
        await m.reply(formatMessage('🎱 8-BALL', ans[crypto.randomInt(0, ans.length)], config.BOT_FOOTER));
        return;
    }

    if (command === 'repeat' && argsText) {
        await m.reply(argsText.slice(0, 500));
        return;
    }

    if (['tagall', 'hidetag', 'promote', 'demote', 'kick', 'add', 'mute', 'unmute', 'lock', 'unlock', 'glink', 'resetglink', 'ginfo', 'leave', 'tagadmins'].includes(command)) {
        if (!isGroup) {
            await m.reply(formatMessage('👥 GROUP ONLY', 'This command can only be used inside a WhatsApp group.', config.BOT_FOOTER));
            return;
        }
        try {
            const meta = await socket.groupMetadata(m.chat);
            const members = meta.participants.map(u => u.id);
            const target = resolveTargetJid(m, argsText);

            if (command === 'tagall' || command === 'hidetag') {
                const text = argsText || `📢 Attention everyone!`;
                await socket.sendMessage(m.chat, { text, mentions: members }, { quoted: m });
            } else if (command === 'tagadmins') {
                const admins = meta.participants.filter(u => u.admin).map(u => u.id);
                await socket.sendMessage(m.chat, { text: argsText || '🛡️ Admins!', mentions: admins }, { quoted: m });
            } else if (command === 'promote') {
                await socket.groupParticipantsUpdate(m.chat, [target], 'promote');
                await m.reply(formatMessage('✅ PROMOTED', `@${target.split('@')[0]} is now an admin.`, config.BOT_FOOTER));
            } else if (command === 'demote') {
                await socket.groupParticipantsUpdate(m.chat, [target], 'demote');
                await m.reply(formatMessage('✅ DEMOTED', `@${target.split('@')[0]} was demoted.`, config.BOT_FOOTER));
            } else if (command === 'kick') {
                await socket.groupParticipantsUpdate(m.chat, [target], 'remove');
                await m.reply(formatMessage('✅ REMOVED', `@${target.split('@')[0]} was removed.`, config.BOT_FOOTER));
            } else if (command === 'add') {
                await socket.groupParticipantsUpdate(m.chat, [target], 'add');
                await m.reply(formatMessage('✅ ADDED', `Added @${target.split('@')[0]}.`, config.BOT_FOOTER));
            } else if (command === 'mute' || command === 'lock') {
                await socket.groupSettingUpdate(m.chat, 'announcement');
                await m.reply(formatMessage('🔒 GROUP LOCKED', 'Only admins can send messages now.', config.BOT_FOOTER));
            } else if (command === 'unmute' || command === 'unlock') {
                await socket.groupSettingUpdate(m.chat, 'not_announcement');
                await m.reply(formatMessage('🔓 GROUP UNLOCKED', 'All members can send messages now.', config.BOT_FOOTER));
            } else if (command === 'glink') {
                const code = await socket.groupInviteCode(m.chat);
                await m.reply(formatMessage('🔗 GROUP LINK', `https://chat.whatsapp.com/${code}`, config.BOT_FOOTER));
            } else if (command === 'resetglink') {
                const code = await socket.groupRevokeInvite(m.chat);
                await m.reply(formatMessage('🔄 LINK RESET', `New link: https://chat.whatsapp.com/${code}`, config.BOT_FOOTER));
            } else if (command === 'ginfo') {
                await m.reply(formatMessage('ℹ️ GROUP INFO', `• *Name:* ${meta.subject}\n• *Members:* ${meta.participants.length}\n• *Desc:* ${meta.desc || 'None'}`, config.BOT_FOOTER));
            } else if (command === 'leave') {
                await m.reply('👋 Goodbye!');
                await socket.groupLeave(m.chat);
            }
        } catch (_) {
            await m.reply(formatMessage('⚠️ GROUP ERROR', 'Make sure the bot is a Group Admin.', config.BOT_FOOTER));
        }
        return;
    }

    if (['jid', 'jid2', 'gjid', 'cid', 'cjid'].includes(command)) {
        await m.reply(formatMessage('🆔 JID', `\`${m.chat}\``, config.BOT_FOOTER));
        return;
    }

    if (['getdp', 'getpp'].includes(command)) {
        const target = resolveTargetJid(m, argsText);
        try {
            const url = await socket.profilePictureUrl(target, 'image');
            await socket.sendMessage(m.chat, { image: { url }, caption: formatMessage('🖼️ PROFILE PIC', target, config.BOT_FOOTER) }, { quoted: m });
        } catch (_) {
            await m.reply(formatMessage('⚠️ ERROR', 'Profile picture not accessible.', config.BOT_FOOTER));
        }
        return;
    }

    if (['calculate', 'calc'].includes(command)) {
        const res = safeMathEval(argsText);
        await m.reply(formatMessage('🧮 CALCULATOR', res ? `${argsText} = *${res}*` : `Example: *${p}calc* 25 * 4`, config.BOT_FOOTER));
        return;
    }

    if (command === 'gpass') {
        const pass = crypto.randomBytes(8).toString('base64').slice(0, 12);
        await m.reply(formatMessage('🔑 GENERATED PASSWORD', `\`\`\`${pass}\`\`\``, config.BOT_FOOTER));
        return;
    }

    if (['date', 'timenow', 'timezone', 'tz'].includes(command)) {
        await m.reply(formatMessage('🕒 TIME', getSriLankaTimestamp(), config.BOT_FOOTER));
        return;
    }

    if (command === 'weather' && argsText) {
        try {
            const res = await axios.get(`https://wttr.in/${encodeURIComponent(argsText)}?format=j1`, { timeout: 15000 });
            const cur = res.data?.current_condition?.[0];
            await m.reply(formatMessage(`⛅ WEATHER — ${argsText.toUpperCase()}`, `• *Temp:* ${cur?.temp_C}°C\n• *Humidity:* ${cur?.humidity}%\n• *Condition:* ${cur?.weatherDesc?.[0]?.value}`, config.BOT_FOOTER));
        } catch (_) {
            await m.reply(formatMessage('⚠️ ERROR', 'Weather data unavailable.', config.BOT_FOOTER));
        }
        return;
    }

    if (['define', 'wikipedia', 'lyrics', 'news', 'news1', 'news2', 'country', 'currency', 'praytime', 'githubstalk', 'yts', 'mvdetail'].includes(command)) {
        if (!argsText) {
            await m.reply(formatMessage(`🔍 ${command.toUpperCase()}`, `Example: *${p}${command}* <search term>`, config.BOT_FOOTER));
            return;
        }
        await m.react('🔍');
        const out = await fetchAiReply(`Provide accurate, concise ${command} details for: ${argsText}`, 'normal', m.sender || m.chat);
        await m.reply(formatMessage(`🔍 ${command.toUpperCase()}`, out || 'No results found.', config.BOT_FOOTER));
        return;
    }

    if (botSettings.fallbackMsg) {
        await m.reply(formatMessage(`⚡ ${command.toUpperCase()}`, `Command *${p}${command}* is active! Provide arguments or reply to a message to use it.`, config.BOT_FOOTER));
    }
}

function setupCommandListener(socket, number) {
    socket.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || !messages || !messages[0]) return;
        try {
            const m = wrapMessage(socket, messages[0]);
            if (!m || !m.message) return;

            const rawBody = (m.body || '').trim();
            if (!rawBody) return;

            const senderJid = m.sender || m.chat;
            if (isUserBlocked(senderJid)) return;

            if (!isWithinRateLimit(senderJid)) {
                await m.reply(formatMessage('⏳ RATE LIMIT', `මිනිත්තුවකට යැවිය හැකි උපරිම පණිවිඩ සීමාව (\`${botSettings.rateLimitPerMin}\`) ඉක්මවා ඇත.`, config.BOT_FOOTER));
                return;
            }

            if (botSettings.readReceipt && m.key) {
                await socket.readMessages([m.key]).catch(() => {});
            }

            const isGroupChat = m.chat.endsWith('@g.us');
            if (isGroupChat && !botSettings.groupChat) {
                return;
            }
            if (!isGroupChat && !botSettings.privateChat) {
                return;
            }

            if (botSettings.autoTyping) {
                await socket.sendPresenceUpdate('composing', m.chat).catch(() => {});
            }

            const lowerBody = rawBody.toLowerCase();
            if (lowerBody === '/reset' || lowerBody === '.reset') {
                clearUserMemory(senderJid);
                await m.reply(formatMessage('🔄 MEMORY RESET', 'ඔබේ AI memory එක reset කරන ලදී.', config.BOT_FOOTER));
                await socket.sendPresenceUpdate('paused', m.chat).catch(() => {});
                return;
            }

            if (botSettings.humanHandover && botSettings.handoverKeywords.includes(lowerBody)) {
                await m.reply(formatMessage('🙋 HUMAN HANDOVER', `ඔබගේ පණිවිඩය Owner / Agent (\`${config.OWNER_NUMBER}\`) වෙත යොමු කරන ලදී.`, config.BOT_FOOTER));
                await socket.sendPresenceUpdate('paused', m.chat).catch(() => {});
                return;
            }

            if (rawBody.startsWith(config.PREFIX)) {
                const withoutPrefix = rawBody.slice(config.PREFIX.length).trim();
                const parts = withoutPrefix.split(/\s+/);
                const command = (parts[0] || '').toLowerCase();
                const argsText = withoutPrefix.slice(parts[0]?.length || 0).trim();

                if (SAFE_COMMANDS.includes(command)) {
                    if (botSettings.autoRecording && ['song', 'song1', 'song2', 'spotify', 'spotify2', 'tts', 'tts2', 'tts3', 'aivoice', 'toptt'].includes(command)) {
                        await socket.sendPresenceUpdate('recording', m.chat).catch(() => {});
                    }
                    await handleSafeCommand(socket, number, m, command, argsText);
                }
            } else if (botSettings.withoutPrefix && botSettings.aiMode && !isGroupChat && rawBody.length > 1) {
                const aiReply = await fetchAiReply(rawBody, 'normal', senderJid);
                if (aiReply) {
                    await m.reply(formatMessage('🤖 AI', aiReply, config.BOT_FOOTER));
                }
            }

            await socket.sendPresenceUpdate('paused', m.chat).catch(() => {});
        } catch (err) {
            console.error('Command listener error:', err.message || err);
        }
    });
}

async function restoreSession(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const credsKey = `creds_${sanitizedNumber}`;
        const { data } = await axios.get(`${FIREBASE_URL}/session/${credsKey}.json`, { timeout: 15000 });
        return data || null;
    } catch (_) {
        return null;
    }
}

async function loadUserConfig(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const configKey = `config_${sanitizedNumber}`;
        const { data } = await axios.get(`${FIREBASE_URL}/session/${configKey}.json`, { timeout: 15000 });
        return data || { ...config };
    } catch (_) {
        return { ...config };
    }
}

async function updateUserConfig(number, newConfig) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const configKey = `config_${sanitizedNumber}`;
    await axios.put(`${FIREBASE_URL}/session/${configKey}.json`, newConfig, { timeout: 15000 });
}

async function fullDeleteSession(number) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    try {
        const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitizedNumber}`);
        if (fs.existsSync(sessionPath)) {
            fs.removeSync(sessionPath);
        }

        const pathsToDelete = [
            `session/creds_${sanitizedNumber}`,
            `numbers/${sanitizedNumber}`,
            `session/config_${sanitizedNumber}`
        ];
        for (const p of pathsToDelete) {
            try {
                await axios.delete(`${FIREBASE_URL}/${p}.json`, { timeout: 10000 });
            } catch (_) {}
        }

        try {
            const numbersRes = await axios.get(`${FIREBASE_URL}/numbers.json`, { timeout: 10000 });
            let numbers = Array.isArray(numbersRes.data) ? numbersRes.data : [];
            numbers = numbers.filter(n => n !== sanitizedNumber);
            await axios.put(`${FIREBASE_URL}/numbers.json`, numbers, { timeout: 10000 });
        } catch (_) {}

        if (activeSockets.has(sanitizedNumber)) {
            try {
                activeSockets.get(sanitizedNumber).ws?.close();
            } catch (_) {}
            activeSockets.delete(sanitizedNumber);
            socketCreationTime.delete(sanitizedNumber);
        }
    } catch (err) {
        console.error(`Failed to delete session for ${sanitizedNumber}:`, err.message);
    }
}

function setupAutoRestart(socket, number) {
    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        const cleanNumber = number.replace(/[^0-9]/g, '');

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;

            if (statusCode === 401) {
                await fullDeleteSession(number);
                try {
                    const caption = formatMessage(
                        '🗑️ SESSION DELETED',
                        '✅ Your session has been deleted due to logout.',
                        config.BOT_FOOTER
                    );
                    const userJid = socket?.user?.id ? jidNormalizedUser(socket.user.id) : null;
                    if (userJid) {
                        const imagePayload = getImagePayload(config.RCD_IMAGE_PATH);
                        if (imagePayload) {
                            await socket.sendMessage(userJid, { image: imagePayload, caption });
                        } else {
                            await socket.sendMessage(userJid, { text: caption });
                        }
                    }
                } catch (_) {}
            } else {
                await delay(10000);
                activeSockets.delete(cleanNumber);
                socketCreationTime.delete(cleanNumber);
                const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
                await EmpirePair(number, mockRes);
            }
        }
    });
}

async function EmpirePair(number, res) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitizedNumber}`);

    await cleanDuplicateFiles(sanitizedNumber);

    const restoredCreds = await restoreSession(sanitizedNumber);
    if (restoredCreds) {
        fs.ensureDirSync(sessionPath);
        fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify(restoredCreds, null, 2));
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const logger = pino({ level: process.env.NODE_ENV === 'production' ? 'fatal' : 'silent' });

    try {
        const socket = makeWASocket({
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            printQRInTerminal: false,
            logger,
            browser: Browsers.macOS('Safari')
        });

        socketCreationTime.set(sanitizedNumber, Date.now());

        setupAutoRestart(socket, sanitizedNumber);
        handleMessageRevocation(socket, sanitizedNumber);
        setupCommandListener(socket, sanitizedNumber);

        if (!socket.authState.creds.registered) {
            let retries = config.MAX_RETRIES;
            let code;
            while (retries > 0) {
                try {
                    await delay(1500);
                    code = await socket.requestPairingCode(sanitizedNumber);
                    break;
                } catch (_) {
                    retries--;
                    await delay(2000 * (config.MAX_RETRIES - retries));
                }
            }
            if (!res.headersSent) {
                res.send({ code });
            }
        }

        socket.ev.on('creds.update', async () => {
            await saveCreds();
            try {
                const fileContent = await fs.readFile(path.join(sessionPath, 'creds.json'), 'utf8');
                await axios.put(`${FIREBASE_URL}/session/creds_${sanitizedNumber}.json`, JSON.parse(fileContent), { timeout: 15000 });
            } catch (_) {}
        });

        socket.ev.on('connection.update', async (update) => {
            const { connection } = update;
            if (connection === 'open') {
                try {
                    await delay(3000);
                    const userJid = jidNormalizedUser(socket.user.id);

                    await loadUserConfig(sanitizedNumber);
                    activeSockets.set(sanitizedNumber, socket);

                    await joinGroupFromConfig(socket, config.GROUP_INVITE_LINK);

                    if (botSettings.welcomeMsg) {
                        const caption = formatMessage(
                            config.BOT_NAME,
                            `✅ Successfully connected!\n\n🔢 Number: ${sanitizedNumber}\n`,
                            config.BOT_FOOTER
                        );
                        const imagePayload = getImagePayload(config.RCD_IMAGE_PATH);
                        if (imagePayload) {
                            await socket.sendMessage(userJid, { image: imagePayload, caption });
                        } else {
                            await socket.sendMessage(userJid, { text: caption });
                        }
                    }

                    let numbers = [];
                    try {
                        const numbersRes = await axios.get(`${FIREBASE_URL}/numbers.json`, { timeout: 15000 });
                        if (Array.isArray(numbersRes.data)) numbers = numbersRes.data;
                    } catch (_) {}
                    if (!numbers.includes(sanitizedNumber)) {
                        numbers.push(sanitizedNumber);
                        await axios.put(`${FIREBASE_URL}/numbers.json`, numbers, { timeout: 15000 }).catch(() => {});
                    }
                } catch (error) {
                    console.error('Connection open error:', error.message);
                }
            }
        });
    } catch (error) {
        console.error('Pairing error:', error.message);
        socketCreationTime.delete(sanitizedNumber);
        if (!res.headersSent) {
            res.status(503).send({ error: 'Service Unavailable' });
        }
    }
}

router.get('/', async (req, res) => {
    const { number } = req.query;
    if (!number) {
        return res.status(400).send({ error: 'Number parameter is required' });
    }
    const clean = number.replace(/[^0-9]/g, '');
    if (activeSockets.has(clean)) {
        return res.status(200).send({
            status: 'already_connected',
            message: 'This number is already connected'
        });
    }
    await EmpirePair(number, res);
});

router.get('/active', (req, res) => {
    res.status(200).send({
        count: activeSockets.size,
        numbers: Array.from(activeSockets.keys())
    });
});

router.get('/ping', (req, res) => {
    res.status(200).send({
        status: 'active',
        message: `👻 ${config.BOT_NAME} is running`,
        activesession: activeSockets.size
    });
});

router.get('/botinfo', async (req, res) => {
    try {
        const bots = Array.from(activeSockets.entries()).map(([number, socket]) => ({
            number,
            status: socket.ws && socket.ws.readyState === 1 ? 'online' : 'offline',
            uptime: getUptimeFormatted(number),
            connectedAt: new Date(socketCreationTime.get(number) || Date.now()).toLocaleString('en-US', { timeZone: botSettings.timezone })
        }));
        res.json({ count: bots.length, bots });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get bot info', details: err.message });
    }
});

router.get('/connect-all', async (req, res) => {
    try {
        const numbersRes = await axios.get(`${FIREBASE_URL}/numbers.json`, { timeout: 15000 });
        const numbers = Array.isArray(numbersRes.data) ? numbersRes.data : [];
        if (numbers.length === 0) {
            return res.status(404).send({ error: 'No numbers found to connect' });
        }
        const results = [];
        for (const number of numbers) {
            if (activeSockets.has(number)) {
                results.push({ number, status: 'already_connected' });
                continue;
            }
            const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
            await EmpirePair(number, mockRes);
            results.push({ number, status: 'connection_initiated' });
        }
        res.status(200).send({ status: 'success', connections: results });
    } catch (error) {
        res.status(500).send({ error: 'Failed to connect all bots' });
    }
});

router.get('/reconnect', async (req, res) => {
    try {
        const { data } = await axios.get(`${FIREBASE_URL}/session.json`, { timeout: 15000 });
        const sessionKeys = Object.keys(data || {}).filter(key =>
            key.startsWith('creds_') && key.endsWith('.json')
        );
        if (sessionKeys.length === 0) {
            return res.status(404).send({ error: 'No session files found in Firebase' });
        }
        const results = [];
        for (const key of sessionKeys) {
            const match = key.match(/creds_(\d+)\.json/);
            if (!match) continue;
            const number = match[1];
            if (activeSockets.has(number)) {
                results.push({ number, status: 'already_connected' });
                continue;
            }
            const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
            await EmpirePair(number, mockRes);
            results.push({ number, status: 'connection_initiated' });
            await delay(1000);
        }
        res.status(200).send({ status: 'success', connections: results });
    } catch (error) {
        res.status(500).send({ error: 'Failed to reconnect bots' });
    }
});

router.get('/update-config', async (req, res) => {
    const { number, config: configString } = req.query;
    if (!number || !configString) {
        return res.status(400).send({ error: 'Number and config are required' });
    }
    let newConfig;
    try {
        newConfig = JSON.parse(configString);
    } catch (_) {
        return res.status(400).send({ error: 'Invalid config format' });
    }
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const socket = activeSockets.get(sanitizedNumber);
    if (!socket) {
        return res.status(404).send({ error: 'No active session found for this number' });
    }
    const otp = generateOTP();
    otpStore.set(sanitizedNumber, { otp, expiry: Date.now() + config.OTP_EXPIRY, newConfig });
    try {
        await sendOTP(socket, sanitizedNumber, otp);
        res.status(200).send({ status: 'otp_sent', message: 'OTP sent to your number' });
    } catch (_) {
        otpStore.delete(sanitizedNumber);
        res.status(500).send({ error: 'Failed to send OTP' });
    }
});

router.get('/verify-otp', async (req, res) => {
    const { number, otp } = req.query;
    if (!number || !otp) {
        return res.status(400).send({ error: 'Number and OTP are required' });
    }
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const storedData = otpStore.get(sanitizedNumber);
    if (!storedData) return res.status(400).send({ error: 'No OTP request found for this number' });
    if (Date.now() >= storedData.expiry) {
        otpStore.delete(sanitizedNumber);
        return res.status(400).send({ error: 'OTP has expired' });
    }
    if (storedData.otp !== otp) {
        return res.status(400).send({ error: 'Invalid OTP' });
    }
    try {
        await updateUserConfig(sanitizedNumber, storedData.newConfig);
        otpStore.delete(sanitizedNumber);
        const socket = activeSockets.get(sanitizedNumber);
        if (socket) {
            const caption = formatMessage(
                '📌 CONFIG UPDATED',
                'Your configuration has been successfully updated!',
                config.BOT_FOOTER
            );
            const imagePayload = getImagePayload(config.RCD_IMAGE_PATH);
            if (imagePayload) {
                await socket.sendMessage(jidNormalizedUser(socket.user.id), { image: imagePayload, caption });
            } else {
                await socket.sendMessage(jidNormalizedUser(socket.user.id), { text: caption });
            }
        }
        res.status(200).send({ status: 'success', message: 'Config updated successfully' });
    } catch (_) {
        res.status(500).send({ error: 'Failed to update config' });
    }
});

router.get('/getabout', async (req, res) => {
    const { number, target } = req.query;
    if (!number || !target) {
        return res.status(400).send({ error: 'Number and target number are required' });
    }
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const socket = activeSockets.get(sanitizedNumber);
    if (!socket) {
        return res.status(404).send({ error: 'No active session found for this number' });
    }
    const targetJid = `${target.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
    try {
        const statusData = await socket.fetchStatus(targetJid);
        res.status(200).send({
            status: 'success',
            number: target,
            about: statusData.status || 'No status available',
            setAt: statusData.setAt ? moment(statusData.setAt).tz(botSettings.timezone).format('YYYY-MM-DD HH:mm:ss') : 'Unknown'
        });
    } catch (_) {
        res.status(500).send({
            status: 'error',
            message: `Failed to fetch About status for ${target}.`
        });
    }
});

process.on('exit', () => {
    activeSockets.forEach((socket, number) => {
        try {
            socket.ws?.close();
        } catch (_) {}
        activeSockets.delete(number);
        socketCreationTime.delete(number);
    });
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err.message || err);
});

async function autoReconnectFromFirebase() {
    try {
        const numbersRes = await axios.get(`${FIREBASE_URL}/numbers.json`, { timeout: 15000 });
        const numbers = Array.isArray(numbersRes.data) ? numbersRes.data : [];
        for (const number of numbers) {
            if (!activeSockets.has(number)) {
                const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
                await EmpirePair(number, mockRes);
                console.log(`🔁 Reconnected from Firebase: ${number}`);
                await delay(1000);
            }
        }
    } catch (error) {
        if (botSettings.logLevel === 'debug') {
            console.error('❌ autoReconnectFromFirebase error:', error.message);
        }
    }
}
autoReconnectFromFirebase();

module.exports = router;
