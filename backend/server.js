require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');

const { initDB } = require('./database');

const portfoliosRouter = require('./routes/portfolios');
const transactionsRouter = require('./routes/transactions');
const stockApiRouter = require('./routes/stock-api');
const authRouter = require('./routes/auth');

const app = express();
const PORT = process.env.PORT || 3000;
const isDev = process.env.NODE_ENV !== 'production';

// Trust the first proxy (hosting reverse proxy)
app.set('trust proxy', 1);

// Security middleware
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            imgSrc: ["'self'", "https://assets.parqet.com", "data:"],
            connectSrc: ["'self'", "https://cdn.jsdelivr.net"],
            frameSrc: ["'none'"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            formAction: ["'self'"],
            upgradeInsecureRequests: isDev ? null : [],
        }
    },
    crossOriginEmbedderPolicy: false,
    hsts: isDev ? false : {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true
    },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
}));

// Permissions-Policy — restrict sensitive browser APIs
app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    next();
});

// Rate limiting
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    message: { error: 'Too many requests, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false
});

const stockLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 120,
    message: { error: 'Too many stock API requests, please slow down.' }
});

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: 'Too many login attempts, please try again later.' }
});

app.use(cors({
    origin: isDev
        ? true
        : (process.env.APP_URL ? [process.env.APP_URL.replace(/\/$/, '')] : false),
    credentials: true
}));
app.use(express.json({ limit: '1mb' }));

// Apply rate limiters
app.use('/api/portfolios', apiLimiter);
app.use('/api/transactions', apiLimiter);
app.use('/api/stocks', stockLimiter);

// Find directory containing index.html
function findStaticDir() {
    const candidates = [
        __dirname,
        path.join(__dirname, 'public'),
        path.join(__dirname, '..'),
    ];
    for (const dir of candidates) {
        try {
            if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
        } catch (e) { /* ignore */ }
    }
    return __dirname;
}
const staticDir = findStaticDir();

// Serve static files with correct Content-Type and Cache-Control
const STATIC = {
    'index.html':    { type: 'text/html; charset=utf-8',          cache: 'no-cache, no-store, must-revalidate' },
    'app.js':        { type: 'application/javascript',             cache: 'public, max-age=3600' },
    'styles.css':    { type: 'text/css',                           cache: 'public, max-age=3600' },
    'config.js':     { type: 'application/javascript',             cache: 'no-cache, no-store, must-revalidate' },
    'favicon.ico':   { type: 'image/x-icon',                       cache: 'public, max-age=604800' },
    'favicon.svg':   { type: 'image/svg+xml',                      cache: 'public, max-age=604800' },
    'robots.txt':    { type: 'text/plain; charset=utf-8',          cache: 'public, max-age=86400' },
    'manifest.json': { type: 'application/manifest+json',          cache: 'public, max-age=3600' },
};

for (const [file, { type, cache }] of Object.entries(STATIC)) {
    app.get('/' + file, (req, res) => {
        const fp = path.join(staticDir, file);
        if (fs.existsSync(fp)) {
            res.setHeader('Content-Type', type);
            res.setHeader('Cache-Control', cache);
            res.sendFile(fp);
        } else {
            res.status(404).send('Not found');
        }
    });
}

// API routes
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/signup', authLimiter);
app.use('/api/auth/forgot-password', authLimiter);
app.use('/api/auth/reset-password', authLimiter);
app.use('/api/auth/2fa/validate', authLimiter);
app.use('/api/auth', authRouter);
app.use('/api/portfolios', portfoliosRouter);
app.use('/api/transactions', transactionsRouter);
app.use('/api/stocks', stockApiRouter);

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// SPA fallback
app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'API endpoint not found' });
    }
    const indexPath = path.join(staticDir, 'index.html');
    if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
    } else {
        res.status(404).send('Application not found');
    }
});

// Error handler - don't leak stack traces in production
app.use((err, req, res, next) => {
    console.error('Request error:', err.message);
    if (isDev) console.error(err.stack);
    res.status(500).json({
        error: isDev ? err.message : 'Internal server error'
    });
});

// Start server
const server = app.listen(PORT, () => {
    console.log(`Server started on port ${PORT} (${isDev ? 'development' : 'production'})`);
});

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Kill the other process or set a different PORT in .env`);
        process.exit(1);
    }
    throw err;
});

initDB()
    .then(() => console.log('Database ready'))
    .catch(err => console.error('DB init failed:', err.message, err.code || '', err.cause || ''));
