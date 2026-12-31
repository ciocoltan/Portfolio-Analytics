const express = require('express');
const router = express.Router();

const isDev = process.env.NODE_ENV !== 'production';

// Yahoo Finance API endpoints
const YAHOO_SEARCH = 'https://query1.finance.yahoo.com/v1/finance/search';
const YAHOO_QUOTE = 'https://query1.finance.yahoo.com/v8/finance/chart';

// Simple in-memory cache
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.time > CACHE_TTL) {
        cache.delete(key);
        return null;
    }
    return entry.data;
}

function setCache(key, data) {
    // Prevent unbounded cache growth
    if (cache.size > 500) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
    }
    cache.set(key, { data, time: Date.now() });
}

function isValidSymbol(str) {
    return typeof str === 'string' && str.length >= 1 && str.length <= 20 && /^[A-Za-z0-9.\-=^]+$/.test(str);
}

const YAHOO_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
};

const FETCH_TIMEOUT_MS = 8000;

async function fetchWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// Search for symbols
router.get('/search', async (req, res) => {
    try {
        const query = req.query.q;
        if (!query || query.length < 1 || query.length > 100) {
            return res.json({ results: [] });
        }

        const cacheKey = `search:${query.toLowerCase()}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        const response = await fetchWithTimeout(
            `${YAHOO_SEARCH}?q=${encodeURIComponent(query)}&quotesCount=15&newsCount=0&enableFuzzyQuery=false&quotesQueryId=tss_match_phrase_query`,
            { headers: YAHOO_HEADERS }
        );

        const data = await response.json();

        const allowedTypes = ['EQUITY', 'ETF', 'CRYPTOCURRENCY', 'MUTUALFUND', 'INDEX', 'CURRENCY', 'FUTURE'];

        let results = (data.quotes || [])
            .filter(q => allowedTypes.includes(q.quoteType))
            .slice(0, 12)
            .map(q => ({
                symbol: q.symbol,
                name: q.shortname || q.longname || q.symbol,
                exchange: q.exchange,
                type: q.quoteType
            }));

        // Add common crypto symbols
        const cryptoKeywords = ['btc', 'bitcoin', 'eth', 'ethereum', 'crypto', 'doge', 'sol', 'xrp', 'ada', 'bnb'];
        const queryLower = query.toLowerCase();

        if (cryptoKeywords.some(k => queryLower.includes(k))) {
            const cryptoSymbols = {
                'btc': { symbol: 'BTC-USD', name: 'Bitcoin USD', type: 'CRYPTOCURRENCY' },
                'bitcoin': { symbol: 'BTC-USD', name: 'Bitcoin USD', type: 'CRYPTOCURRENCY' },
                'eth': { symbol: 'ETH-USD', name: 'Ethereum USD', type: 'CRYPTOCURRENCY' },
                'ethereum': { symbol: 'ETH-USD', name: 'Ethereum USD', type: 'CRYPTOCURRENCY' },
                'doge': { symbol: 'DOGE-USD', name: 'Dogecoin USD', type: 'CRYPTOCURRENCY' },
                'sol': { symbol: 'SOL-USD', name: 'Solana USD', type: 'CRYPTOCURRENCY' },
                'xrp': { symbol: 'XRP-USD', name: 'XRP USD', type: 'CRYPTOCURRENCY' },
                'ada': { symbol: 'ADA-USD', name: 'Cardano USD', type: 'CRYPTOCURRENCY' },
                'bnb': { symbol: 'BNB-USD', name: 'BNB USD', type: 'CRYPTOCURRENCY' },
                'ltc': { symbol: 'LTC-USD', name: 'Litecoin USD', type: 'CRYPTOCURRENCY' },
                'avax': { symbol: 'AVAX-USD', name: 'Avalanche USD', type: 'CRYPTOCURRENCY' },
                'dot': { symbol: 'DOT-USD', name: 'Polkadot USD', type: 'CRYPTOCURRENCY' }
            };

            Object.keys(cryptoSymbols).forEach(key => {
                if (queryLower.includes(key)) {
                    const crypto = cryptoSymbols[key];
                    if (!results.some(r => r.symbol === crypto.symbol)) {
                        results.unshift({ ...crypto, exchange: 'CCC' });
                    }
                }
            });
        }

        const result = { results: results.slice(0, 12) };
        setCache(cacheKey, result);
        res.json(result);
    } catch (error) {
        console.error('Search error:', error.message);
        res.json({ results: [] });
    }
});

// Get quote for a symbol
router.get('/quote/:symbol', async (req, res) => {
    try {
        const symbol = req.params.symbol.toUpperCase();
        if (!isValidSymbol(symbol)) return res.status(400).json({ error: 'Invalid symbol' });

        const cacheKey = `quote:${symbol}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        const response = await fetchWithTimeout(
            `${YAHOO_QUOTE}/${encodeURIComponent(symbol)}?interval=1d&range=1d`,
            { headers: YAHOO_HEADERS }
        );

        const data = await response.json();
        const result = data.chart?.result?.[0];

        if (!result) return res.status(404).json({ error: 'Symbol not found' });

        const meta = result.meta;
        const price = meta.regularMarketPrice || meta.previousClose;

        const quote = {
            symbol: meta.symbol,
            name: meta.shortName || meta.longName || symbol,
            price,
            currency: meta.currency,
            exchange: meta.exchangeName,
            previousClose: meta.previousClose,
            change: price - meta.previousClose,
            changePercent: ((price - meta.previousClose) / meta.previousClose) * 100
        };

        setCache(cacheKey, quote);
        res.json(quote);
    } catch (error) {
        console.error('Quote error:', error.message);
        res.status(500).json({ error: 'Failed to get quote' });
    }
});

// Get multiple quotes at once
router.get('/quotes', async (req, res) => {
    try {
        const symbols = (req.query.symbols?.split(',') || []).filter(s => isValidSymbol(s));
        if (symbols.length === 0) return res.json({ quotes: {} });

        const quotes = {};
        const uncached = [];

        // Check cache first
        for (const symbol of symbols) {
            const cached = getCached(`quote:${symbol}`);
            if (cached) {
                quotes[symbol] = {
                    price: cached.price,
                    name: cached.name,
                    change: cached.change,
                    changePercent: cached.changePercent
                };
            } else {
                uncached.push(symbol);
            }
        }

        // Fetch uncached in parallel
        await Promise.all(uncached.map(async (symbol) => {
            try {
                const response = await fetchWithTimeout(
                    `${YAHOO_QUOTE}/${encodeURIComponent(symbol)}?interval=1d&range=1d`,
                    { headers: YAHOO_HEADERS }
                );
                const data = await response.json();
                const result = data.chart?.result?.[0];

                if (result) {
                    const meta = result.meta;
                    const price = meta.regularMarketPrice || meta.previousClose;
                    const quote = {
                        price,
                        name: meta.shortName || meta.longName || symbol,
                        change: price - meta.previousClose,
                        changePercent: ((price - meta.previousClose) / meta.previousClose) * 100
                    };
                    quotes[symbol] = quote;
                    setCache(`quote:${symbol}`, { ...quote, symbol, currency: meta.currency, exchange: meta.exchangeName, previousClose: meta.previousClose });
                }
            } catch (e) {
                console.error(`Failed to get quote for ${symbol}:`, e.message);
            }
        }));

        res.json({ quotes });
    } catch (error) {
        console.error('Quotes error:', error.message);
        res.status(500).json({ error: 'Failed to get quotes' });
    }
});

// Get dividend history for a symbol
router.get('/dividends/:symbol', async (req, res) => {
    try {
        const symbol = req.params.symbol.toUpperCase();
        if (!isValidSymbol(symbol)) return res.status(400).json({ error: 'Invalid symbol' });

        const range = req.query.range || '5y';
        const validRanges = ['1y', '2y', '5y', '10y', 'max'];
        const safeRange = validRanges.includes(range) ? range : '5y';

        const cacheKey = `dividends:${symbol}:${safeRange}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        const response = await fetchWithTimeout(
            `${YAHOO_QUOTE}/${encodeURIComponent(symbol)}?interval=1d&range=${safeRange}&events=div`,
            { headers: YAHOO_HEADERS }
        );

        const data = await response.json();
        const result = data.chart?.result?.[0];

        if (!result) return res.status(404).json({ error: 'Symbol not found' });

        const events = result.events?.dividends || {};
        const dividends = Object.values(events).map(d => ({
            date: new Date(d.date * 1000).toISOString().split('T')[0],
            amount: d.amount
        })).sort((a, b) => a.date.localeCompare(b.date));

        const responseData = { symbol, dividends };
        setCache(cacheKey, responseData);
        res.json(responseData);
    } catch (error) {
        console.error('Dividends error:', error.message);
        res.status(500).json({ error: 'Failed to get dividend history' });
    }
});

// Get price history for a symbol
router.get('/price-history/:symbol', async (req, res) => {
    try {
        const symbol = req.params.symbol.toUpperCase();
        if (!isValidSymbol(symbol)) return res.status(400).json({ error: 'Invalid symbol' });

        const period = req.query.period || '1y';

        const rangeMap = {
            '7d':  { range: '7d',  interval: '1d' },
            '1m':  { range: '1mo', interval: '1d' },
            '3m':  { range: '3mo', interval: '1d' },
            '6m':  { range: '6mo', interval: '1d' },
            'ytd': { range: 'ytd', interval: '1d' },
            '1y':  { range: '1y',  interval: '1d' },
            '5y':  { range: '5y',  interval: '1wk' },
            'all': { range: 'max', interval: '1mo' }
        };
        const { range, interval } = rangeMap[period] || rangeMap['1y'];

        const cacheKey = `history:${symbol}:${period}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        const response = await fetchWithTimeout(
            `${YAHOO_QUOTE}/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`,
            { headers: YAHOO_HEADERS }
        );

        const data = await response.json();
        const result = data.chart?.result?.[0];
        if (!result) return res.status(404).json({ error: 'Symbol not found' });

        const timestamps = result.timestamp || [];
        const closes = result.indicators?.quote?.[0]?.close || [];

        const history = timestamps
            .map((ts, i) => ({ date: new Date(ts * 1000).toISOString().split('T')[0], close: closes[i] }))
            .filter(d => d.close != null);

        const responseData = { symbol, history };
        setCache(cacheKey, responseData);
        res.json(responseData);
    } catch (error) {
        console.error('Price history error:', error.message);
        res.status(500).json({ error: 'Failed to get price history' });
    }
});

// Get quotes + dividend yield for multiple symbols
router.get('/full-quotes', async (req, res) => {
    try {
        const symbols = (req.query.symbols?.split(',') || []).filter(s => isValidSymbol(s));
        if (symbols.length === 0) return res.json({ quotes: {} });

        const quotes = {};

        await Promise.all(symbols.map(async (symbol) => {
            try {
                const cacheKey = `full-quote:${symbol}`;
                const cached = getCached(cacheKey);
                if (cached) { quotes[symbol] = cached; return; }

                const response = await fetchWithTimeout(
                    `${YAHOO_QUOTE}/${encodeURIComponent(symbol)}?interval=1d&range=1y&events=div`,
                    { headers: YAHOO_HEADERS }
                );
                const data = await response.json();
                const result = data.chart?.result?.[0];

                if (result) {
                    const meta = result.meta;
                    const price = meta.regularMarketPrice || meta.previousClose;

                    const divEvents = result.events?.dividends || {};
                    const oneYearAgo = Date.now() - 365 * 24 * 60 * 60 * 1000;
                    let annualDividend = 0;
                    const recentDividends = [];

                    for (const d of Object.values(divEvents)) {
                        const divDate = new Date(d.date * 1000);
                        recentDividends.push({
                            date: divDate.toISOString().split('T')[0],
                            amount: d.amount
                        });
                        if (d.date * 1000 >= oneYearAgo) {
                            annualDividend += d.amount;
                        }
                    }

                    const dividendYield = price > 0 ? (annualDividend / price) * 100 : 0;

                    const quoteData = {
                        price,
                        name: meta.shortName || meta.longName || symbol,
                        previousClose: meta.previousClose,
                        change: price - meta.previousClose,
                        changePercent: ((price - meta.previousClose) / meta.previousClose) * 100,
                        dividendYield: Math.round(dividendYield * 100) / 100,
                        annualDividend: Math.round(annualDividend * 100) / 100,
                        recentDividends: recentDividends.sort((a, b) => a.date.localeCompare(b.date))
                    };

                    quotes[symbol] = quoteData;
                    setCache(cacheKey, quoteData);
                }
            } catch (e) {
                console.error(`Failed to get full quote for ${symbol}:`, e.message);
            }
        }));

        res.json({ quotes });
    } catch (error) {
        console.error('Full quotes error:', error.message);
        res.status(500).json({ error: 'Failed to get quotes' });
    }
});

module.exports = router;
