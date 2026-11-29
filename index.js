const express = require('express');
const path = require('path');
const fs = require('fs-extra');

const app = express();
const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const mediaDir = path.join(__dirname, 'media');
if (fs.existsSync(mediaDir)) {
    app.use('/media', express.static(mediaDir));
}
app.use(express.static(__dirname));

let pairRouter = null;
try {
    pairRouter = require('./pair');
} catch (err) {
    console.error('❌ Failed to load ./pair.js:', err.message || err);
}

if (pairRouter) {
    app.use('/code', pairRouter);
    app.use('/pair', pairRouter);
    app.use('/', pairRouter);
}

app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        bot: 'LOS_KING_XMD',
        owner: 'SHAWIN BOY',
        port: PORT
    });
});

app.use((req, res) => {
    res.status(404).json({
        error: 'Not Found',
        path: req.originalUrl
    });
});

app.use((err, req, res, next) => {
    console.error('❌ Express Error:', err.message || err);
    if (!res.headersSent) {
        res.status(500).json({
            error: 'Internal Server Error',
            message: err.message || 'Unexpected server error'
        });
    }
});

const server = app.listen(PORT, () => {
    console.log(`🚀 LOS_KING_XMD server running on port ${PORT}`);
});

server.on('error', (err) => {
    console.error('❌ Server listen error:', err.message || err);
});

process.on('unhandledRejection', (reason) => {
    console.error('❌ Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught Exception:', err.message || err);
});
