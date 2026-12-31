const express = require('express');
const router = express.Router();
const { pool } = require('../database');
const { authenticate, getAllowedUserIds, checkPortfolioAccess } = require('../middleware/auth');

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

// ============ AUTH HELPERS ============

async function getAccessiblePortfolioIds(user) {
    const userIds = await getAllowedUserIds(user);
    if (userIds === null) {
        // super_admin: all portfolios
        const result = await pool.query('SELECT id FROM portfolios');
        return result.rows.map(r => r.id);
    }
    const placeholders = userIds.map((_, i) => `$${i + 1}`).join(',');
    const result = await pool.query(`SELECT id FROM portfolios WHERE user_id IN (${placeholders})`, userIds);
    return result.rows.map(r => r.id);
}

function portfolioIdFilter(portfolioIds, paramOffset = 1) {
    if (!portfolioIds || portfolioIds.length === 0) return { clause: 'AND 1=0', params: [] };
    const placeholders = portfolioIds.map((_, i) => `$${paramOffset + i}`).join(',');
    return { clause: `AND portfolio_id IN (${placeholders})`, params: portfolioIds };
}

// ============ HELPERS ============

function calculateXIRR(cashFlows) {
    if (!cashFlows || cashFlows.length < 2) return 0;

    const days = cashFlows.map(cf => {
        const d = new Date(cf.date);
        return (d - new Date(cashFlows[0].date)) / (1000 * 60 * 60 * 24);
    });

    let rate = 0.1;

    for (let iteration = 0; iteration < 100; iteration++) {
        let npv = 0;
        let dnpv = 0;

        for (let i = 0; i < cashFlows.length; i++) {
            const t = days[i] / 365;
            const factor = Math.pow(1 + rate, t);
            if (!isFinite(factor) || factor === 0) break;
            npv += cashFlows[i].amount / factor;
            dnpv -= (t * cashFlows[i].amount) / (factor * (1 + rate));
        }

        if (Math.abs(dnpv) < 1e-10) break;

        const newRate = rate - npv / dnpv;

        if (Math.abs(newRate - rate) < 1e-7) {
            rate = newRate;
            break;
        }
        rate = newRate;

        if (rate < -0.99) rate = -0.99;
        if (rate > 10) rate = 10;
    }

    return isFinite(rate) ? rate * 100 : 0;
}

async function getHoldings(portfolioId, includeSold = false, scopedIds = null) {
    const isAll = portfolioId === 'all';
    let portfolioFilter, params;
    if (isAll && scopedIds) {
        const f = portfolioIdFilter(scopedIds);
        portfolioFilter = f.clause;
        params = f.params;
    } else if (isAll) {
        portfolioFilter = '';
        params = [];
    } else {
        portfolioFilter = 'AND portfolio_id = $1';
        params = [portfolioId];
    }
    const havingClause = includeSold ? '' : 'HAVING (SUM(CASE WHEN type = \'buy\' THEN shares ELSE 0 END) - SUM(CASE WHEN type = \'sell\' THEN shares ELSE 0 END)) > 0.0001';

    const result = await pool.query(`
        SELECT
            symbol,
            MAX(name) as name,
            SUM(CASE WHEN type = 'buy' THEN shares ELSE 0 END) as total_bought,
            SUM(CASE WHEN type = 'sell' THEN shares ELSE 0 END) as total_sold,
            SUM(CASE WHEN type = 'buy' THEN (shares * price) + COALESCE(commission, 0) ELSE 0 END) as total_cost,
            SUM(CASE WHEN type = 'buy' THEN (shares * price) ELSE 0 END) as total_cost_no_fees,
            SUM(CASE WHEN type = 'sell' THEN (shares * price) - COALESCE(commission, 0) ELSE 0 END) as total_sold_value,
            SUM(CASE WHEN type = 'buy' THEN COALESCE(commission, 0) ELSE 0 END) +
            SUM(CASE WHEN type = 'sell' THEN COALESCE(commission, 0) ELSE 0 END) as total_commission,
            MAX(current_price) as current_price,
            MAX(COALESCE(prev_close_price, 0)) as prev_close_price,
            MAX(dividend_yield) as dividend_yield,
            MAX(currency) as currency,
            MAX(sector) as sector,
            MAX(country) as country,
            MAX(asset_class) as asset_class
        FROM transactions
        WHERE type IN ('buy', 'sell') ${portfolioFilter}
        GROUP BY symbol
        ${havingClause}
    `, params);

    return result.rows;
}

// Compute running average cost basis per symbol.
// Unlike total_cost/total_bought, this resets the cost basis when a position
// is fully closed (all shares sold) and then re-opened — giving the true
// cost of only the shares currently held.
async function computeRunningCostBasis(portfolioId, scopedIds = null) {
    const isAll = portfolioId === 'all';
    let whereClause, params;
    if (isAll && scopedIds) {
        const f = portfolioIdFilter(scopedIds);
        whereClause = `WHERE type IN ('buy', 'sell') ${f.clause}`;
        params = f.params;
    } else if (isAll) {
        whereClause = "WHERE type IN ('buy', 'sell')";
        params = [];
    } else {
        whereClause = "WHERE type IN ('buy', 'sell') AND portfolio_id = $1";
        params = [portfolioId];
    }

    const result = await pool.query(`
        SELECT symbol, type, shares, price, commission
        FROM transactions
        ${whereClause}
        ORDER BY symbol, date ASC, id ASC
    `, params);

    const map = {}; // symbol → { totalCost, totalShares, realizedGain, realizedCostBasis }
    for (const tx of result.rows) {
        if (!map[tx.symbol]) map[tx.symbol] = { totalCost: 0, totalShares: 0, realizedGain: 0, realizedCostBasis: 0 };
        const b = map[tx.symbol];
        const shares = parseFloat(tx.shares) || 0;
        const price = parseFloat(tx.price) || 0;
        const commission = parseFloat(tx.commission) || 0;
        if (!shares || !price) continue; // skip malformed rows

        if (tx.type === 'buy') {
            b.totalCost += shares * price + commission;
            b.totalShares += shares;
        } else if (tx.type === 'sell') {
            const avgCost = b.totalShares > 0 ? b.totalCost / b.totalShares : 0;
            const costOfSold = shares * avgCost;
            b.realizedGain += (shares * price - commission) - costOfSold;
            b.realizedCostBasis += costOfSold;
            b.totalCost -= costOfSold;
            b.totalShares -= shares;
            if (b.totalShares < 0.0001) { b.totalCost = 0; b.totalShares = 0; }
        }
    }
    return map;
}

async function getDividendsReceived(portfolioId, scopedIds = null) {
    const isAll = portfolioId === 'all';
    let whereClause, params;
    if (isAll && scopedIds) {
        const f = portfolioIdFilter(scopedIds);
        whereClause = `WHERE type = 'dividend' ${f.clause}`;
        params = f.params;
    } else if (isAll) {
        whereClause = "WHERE type = 'dividend'";
        params = [];
    } else {
        whereClause = "WHERE portfolio_id = $1 AND type = 'dividend'";
        params = [portfolioId];
    }

    const result = await pool.query(`
        SELECT symbol, SUM(price) as total_dividends, COUNT(*) as payment_count
        FROM transactions
        ${whereClause}
        GROUP BY symbol
    `, params);

    return result.rows;
}

async function computePortfolioStats(portfolioId, scopedIds = null) {
    const isAll = portfolioId === 'all';
    let whereClause, params;
    if (isAll && scopedIds) {
        const f = portfolioIdFilter(scopedIds);
        whereClause = `WHERE 1=1 ${f.clause}`;
        params = f.params;
    } else if (isAll) {
        whereClause = '';
        params = [];
    } else {
        whereClause = 'WHERE portfolio_id = $1';
        params = [portfolioId];
    }

    const totalsResult = await pool.query(`
        SELECT
            SUM(CASE WHEN type = 'buy' THEN (shares * price) + COALESCE(commission, 0) ELSE 0 END) as "totalInvested",
            SUM(CASE WHEN type = 'sell' THEN (shares * price) - COALESCE(commission, 0) ELSE 0 END) as "totalSold",
            SUM(CASE WHEN type = 'dividend' THEN price ELSE 0 END) as "totalDividendsReceived",
            SUM(COALESCE(commission, 0)) as "totalCommissions"
        FROM transactions
        ${whereClause}
    `, params);
    const totals = totalsResult.rows[0];

    const [holdings, divData, costBasisMap] = await Promise.all([
        getHoldings(portfolioId, false, scopedIds),
        getDividendsReceived(portfolioId, scopedIds),
        computeRunningCostBasis(portfolioId, scopedIds),
    ]);
    const dividendsMap = {};
    divData.forEach(d => { dividendsMap[d.symbol] = d.total_dividends; });

    let currentValue = 0, totalCost = 0, annualDividends = 0, totalRealizedGain = 0;

    holdings.forEach(h => {
        const shares = parseFloat(h.total_bought) - parseFloat(h.total_sold);
        const cb = costBasisMap[h.symbol] || { totalCost: 0, totalShares: 0, realizedGain: 0 };
        const value = shares * parseFloat(h.current_price);
        currentValue += value;
        totalCost += cb.totalCost;
        annualDividends += (shares * parseFloat(h.current_price) * parseFloat(h.dividend_yield)) / 100;
    });

    // Sum realized gains from ALL symbols in costBasisMap, including fully closed positions
    // (holdings only contains active positions, so closed ones would be missed otherwise)
    for (const cb of Object.values(costBasisMap)) {
        totalRealizedGain += isNaN(cb.realizedGain) ? 0 : cb.realizedGain;
    }

    // IRR calculation
    const allTxResult = await pool.query(`
        SELECT type, symbol, shares, price, commission, date
        FROM transactions
        ${whereClause}
        ORDER BY date
    `, params);

    // Build cash flows for overall IRR and holdings-only IRR.
    // parseFloat() is required — PostgreSQL returns NUMERIC columns as strings,
    // and `number + string` does concatenation instead of addition.
    const activeSymbols = new Set(holdings.map(h => h.symbol));
    const cashFlows = [];
    const holdingsCashFlows = [];

    allTxResult.rows.forEach(tx => {
        const shares = parseFloat(tx.shares) || 0;
        const price = parseFloat(tx.price) || 0;
        const commission = parseFloat(tx.commission) || 0;

        if (tx.type === 'buy') {
            const amount = -(shares * price + commission);
            cashFlows.push({ amount, date: tx.date });
            if (activeSymbols.has(tx.symbol)) {
                holdingsCashFlows.push({ amount, date: tx.date });
            }
        } else if (tx.type === 'sell') {
            const amount = shares * price - commission;
            cashFlows.push({ amount, date: tx.date });
            // exclude sells from holdings-only IRR (we still hold the position)
        } else if (tx.type === 'dividend') {
            cashFlows.push({ amount: price, date: tx.date });
            if (activeSymbols.has(tx.symbol)) {
                holdingsCashFlows.push({ amount: price, date: tx.date });
            }
        }
    });

    const today = new Date().toISOString().split('T')[0];
    if (currentValue > 0) {
        cashFlows.push({ amount: currentValue, date: today });
        holdingsCashFlows.push({ amount: currentValue, date: today });
    }
    const irr = calculateXIRR(cashFlows);
    const holdingsIrr = calculateXIRR(holdingsCashFlows);

    // Fetch cash balance from cash_entries (deposits - withdrawals)
    let cashBalance = 0;
    if (!isAll) {
        const cbResult = await pool.query(
            `SELECT COALESCE(SUM(CASE WHEN type='deposit' THEN amount ELSE -amount END), 0) AS balance
             FROM cash_entries WHERE portfolio_id = $1`,
            [portfolioId]
        );
        cashBalance = parseFloat(cbResult.rows[0]?.balance) || 0;
    } else {
        let cbQuery, cbParams;
        if (scopedIds && scopedIds.length > 0) {
            const ph = scopedIds.map((_, i) => `$${i + 1}`).join(',');
            cbQuery = `SELECT COALESCE(SUM(CASE WHEN type='deposit' THEN amount ELSE -amount END), 0) AS balance
                       FROM cash_entries WHERE portfolio_id IN (${ph})`;
            cbParams = scopedIds;
        } else {
            cbQuery = `SELECT COALESCE(SUM(CASE WHEN type='deposit' THEN amount ELSE -amount END), 0) AS balance
                       FROM cash_entries`;
            cbParams = [];
        }
        const cbResult = await pool.query(cbQuery, cbParams);
        cashBalance = parseFloat(cbResult.rows[0]?.balance) || 0;
    }

    const totalInvested = (parseFloat(totals.totalInvested) || 0) + cashBalance;
    const totalSold = parseFloat(totals.totalSold) || 0;
    const totalDividendsReceived = parseFloat(totals.totalDividendsReceived) || 0;
    const effectiveValue = currentValue + cashBalance;

    // Fetch invested_entries total (user-defined invested capital)
    let investedEntriesTotal = 0;
    try {
        let ieResult;
        if (!isAll) {
            ieResult = await pool.query(
                `SELECT COALESCE(SUM(amount), 0) AS total FROM invested_entries WHERE portfolio_id = $1`,
                [portfolioId]
            );
        } else if (scopedIds && scopedIds.length > 0) {
            const ph = scopedIds.map((_, i) => `$${i + 1}`).join(',');
            ieResult = await pool.query(
                `SELECT COALESCE(SUM(amount), 0) AS total FROM invested_entries WHERE portfolio_id IN (${ph}) OR portfolio_id IS NULL`,
                scopedIds
            );
        } else {
            ieResult = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM invested_entries`);
        }
        investedEntriesTotal = parseFloat(ieResult.rows[0]?.total) || 0;
    } catch (e) { /* ignore if table not yet created */ }

    const unrealizedGain = currentValue - totalCost;
    const unrealizedGainPercent = totalCost > 0 ? (unrealizedGain / totalCost) * 100 : 0;

    // Total return = unrealized gain + realized gain from sells + dividends
    // This bottom-up formula is always correct regardless of how many buy/sell cycles
    // occurred. The old formula (totalSold + currentValue - baseInvested) double-counts
    // sell proceeds that were reinvested into new positions.
    const totalReturn = unrealizedGain + totalRealizedGain + totalDividendsReceived;

    // For % we use the actual total cost basis (cost of current holdings + cost basis of
    // everything ever sold). If the user has invested_entries we keep that as the reference
    // for the "invested" label, but the % gain is still calculated on actual cost.
    const baseInvested = investedEntriesTotal > 0 ? investedEntriesTotal : totalInvested;
    const totalReturnPercent = baseInvested > 0 ? (totalReturn / baseInvested) * 100 : 0;

    // Daily change from prev_close_price
    let dailyChange = 0;
    let dailyChangePct = 0;
    try {
        let prevValue = 0;
        for (const h of holdings) {
            const shares = parseFloat(h.total_bought) - parseFloat(h.total_sold);
            const prevClose = parseFloat(h.prev_close_price) || 0;
            if (shares > 0 && prevClose > 0) {
                prevValue += shares * prevClose;
            }
        }
        if (prevValue > 0) {
            dailyChange = currentValue - prevValue;
            dailyChangePct = (dailyChange / prevValue) * 100;
        }
    } catch (e) { console.error('Daily change calculation error:', e.message); }

    return {
        totalValue: effectiveValue,
        cashBalance,
        totalCost,
        totalGain: unrealizedGain,
        totalGainPercent: unrealizedGainPercent,
        realizedGain: totalRealizedGain + totalDividendsReceived,
        totalInvested: baseInvested,
        investedEntriesTotal,
        totalSold,
        totalReturn,
        totalReturnPercent,
        totalDividendsReceived,
        annualDividends,
        dividendYield: currentValue > 0 ? (annualDividends / currentValue) * 100 : 0,
        totalCommissions: parseFloat(totals.totalCommissions) || 0,
        holdingsCount: holdings.length,
        irr,
        holdingsIrr,
        dailyChange,
        dailyChangePct
    };
}

// ============ ROUTES ============

// Get all portfolios
router.get('/', authenticate, async (req, res) => {
    try {
        const userIds = await getAllowedUserIds(req.user);
        let result;
        if (userIds === null) {
            result = await pool.query(`
                SELECT p.*,
                       (SELECT COUNT(*) FROM transactions WHERE portfolio_id = p.id AND type != 'dividend') as holdings_count,
                       (SELECT COUNT(*) FROM transactions WHERE portfolio_id = p.id) as transactions_count
                FROM portfolios p
                ORDER BY p.created_at DESC
            `);
        } else {
            const placeholders = userIds.map((_, i) => `$${i + 1}`).join(',');
            result = await pool.query(`
                SELECT p.*,
                       (SELECT COUNT(*) FROM transactions WHERE portfolio_id = p.id AND type != 'dividend') as holdings_count,
                       (SELECT COUNT(*) FROM transactions WHERE portfolio_id = p.id) as transactions_count
                FROM portfolios p
                WHERE p.user_id IN (${placeholders})
                ORDER BY p.created_at DESC
            `, userIds);
        }
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get yearly statistics for a portfolio (or all)
router.get('/yearly-stats/:id', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const whereClause = isAll ? '' : 'WHERE portfolio_id = $1';
        const params = isAll ? [] : [portfolioId];

        const txResult = await pool.query(`
            SELECT
                LEFT(date, 4) as year,
                type,
                SUM(CASE WHEN type = 'buy' THEN (shares * price) + COALESCE(commission, 0) ELSE 0 END) as invested,
                SUM(CASE WHEN type = 'sell' THEN (shares * price) - COALESCE(commission, 0) ELSE 0 END) as sold,
                SUM(CASE WHEN type = 'dividend' THEN price ELSE 0 END) as dividends,
                SUM(COALESCE(commission, 0)) as commissions,
                COUNT(*) as transaction_count
            FROM transactions
            ${whereClause}
            GROUP BY LEFT(date, 4), type
            ORDER BY year DESC
        `, params);

        const detailedTxResult = await pool.query(`
            SELECT LEFT(date, 4) as year, symbol, type, shares, price, shares * price as total
            FROM transactions
            ${whereClause}
            ORDER BY date
        `, params);

        // Calculate realized gains
        const symbolCosts = {};
        const yearlyRealized = {};

        detailedTxResult.rows.forEach(tx => {
            if (!symbolCosts[tx.symbol]) {
                symbolCosts[tx.symbol] = { totalCost: 0, totalShares: 0 };
            }
            if (tx.type === 'buy') {
                symbolCosts[tx.symbol].totalCost += parseFloat(tx.total);
                symbolCosts[tx.symbol].totalShares += parseFloat(tx.shares);
            } else if (tx.type === 'sell') {
                const avgCost = symbolCosts[tx.symbol].totalShares > 0
                    ? symbolCosts[tx.symbol].totalCost / symbolCosts[tx.symbol].totalShares
                    : 0;
                const costBasis = avgCost * parseFloat(tx.shares);
                const realized = parseFloat(tx.total) - costBasis;
                if (!yearlyRealized[tx.year]) yearlyRealized[tx.year] = 0;
                yearlyRealized[tx.year] += realized;
                symbolCosts[tx.symbol].totalCost -= costBasis;
                symbolCosts[tx.symbol].totalShares -= parseFloat(tx.shares);
            }
        });

        const yearlyData = {};
        txResult.rows.forEach(t => {
            if (!yearlyData[t.year]) {
                yearlyData[t.year] = { year: t.year, invested: 0, sold: 0, dividends: 0, commissions: 0, transactions: 0, realizedGain: 0 };
            }
            yearlyData[t.year].invested += parseFloat(t.invested) || 0;
            yearlyData[t.year].sold += parseFloat(t.sold) || 0;
            yearlyData[t.year].dividends += parseFloat(t.dividends) || 0;
            yearlyData[t.year].commissions += parseFloat(t.commissions) || 0;
            yearlyData[t.year].transactions += parseInt(t.transaction_count) || 0;
        });

        Object.keys(yearlyRealized).forEach(year => {
            if (yearlyData[year]) yearlyData[year].realizedGain = yearlyRealized[year];
        });

        const holdings = await getHoldings(portfolioId);
        let totalCostBasis = 0, currentValue = 0;
        holdings.forEach(h => {
            const shares = h.total_bought - h.total_sold;
            if (shares > 0) {
                const avgCost = h.total_cost_no_fees / h.total_bought;
                totalCostBasis += shares * avgCost;
                currentValue += shares * h.current_price;
            }
        });

        const totalInvested = Object.values(yearlyData).reduce((sum, y) => sum + y.invested - y.sold, 0);
        const totalRealized = Object.values(yearlyData).reduce((sum, y) => sum + y.realizedGain, 0);

        const yearlyStats = Object.values(yearlyData).map(y => ({
            ...y,
            realizedGainPercent: y.invested > 0 ? (y.realizedGain / y.invested) * 100 : 0
        })).sort((a, b) => b.year.localeCompare(a.year));

        res.json({
            yearlyStats,
            summary: {
                totalInvested,
                currentValue,
                totalGain: currentValue - totalInvested + totalRealized,
                totalGainPercent: totalInvested > 0 ? ((currentValue - totalInvested + totalRealized) / totalInvested) * 100 : 0,
                unrealizedGain: currentValue - totalCostBasis,
                unrealizedGainPercent: totalCostBasis > 0 ? ((currentValue - totalCostBasis) / totalCostBasis) * 100 : 0,
                realizedGain: totalRealized,
                totalDividends: yearlyStats.reduce((sum, y) => sum + y.dividends, 0),
                totalCommissions: yearlyStats.reduce((sum, y) => sum + y.commissions, 0)
            }
        });
    } catch (error) {
        console.error('Yearly stats error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get all portfolios combined stats
router.get('/all/stats', authenticate, async (req, res) => {
    try {
        const scopedIds = await getAccessiblePortfolioIds(req.user);
        res.json(await computePortfolioStats('all', scopedIds));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get all holdings combined
router.get('/all/holdings', authenticate, async (req, res) => {
    try {
        const includeSold = req.query.includeSold === 'true';
        const scopedIds = await getAccessiblePortfolioIds(req.user);
        const [holdings, divData, costBasisMap] = await Promise.all([
            getHoldings('all', includeSold, scopedIds),
            getDividendsReceived('all', scopedIds),
            computeRunningCostBasis('all', scopedIds),
        ]);
        const dividendsMap = {};
        divData.forEach(d => { dividendsMap[d.symbol] = d.total_dividends; });

        const result = holdings.map(h => {
            const shares = parseFloat(h.total_bought) - parseFloat(h.total_sold);
            const cb = costBasisMap[h.symbol] || { totalCost: 0, totalShares: 0, realizedGain: 0, realizedCostBasis: 0 };
            const avgCost = cb.totalShares > 0 ? cb.totalCost / cb.totalShares : 0;
            const currentValue = shares * h.current_price;
            const totalCostForShares = cb.totalCost;
            const gain = currentValue - totalCostForShares;
            const gainPercent = totalCostForShares > 0 ? (gain / totalCostForShares) * 100 : 0;
            const prevClose = parseFloat(h.prev_close_price) || h.current_price;
            const dailyChangePercent = prevClose > 0 ? ((h.current_price - prevClose) / prevClose) * 100 : 0;
            const realizedGainPercent = cb.realizedCostBasis > 0 ? (cb.realizedGain / cb.realizedCostBasis) * 100 : 0;

            return {
                symbol: h.symbol,
                name: h.name,
                shares,
                avgCost,
                currentPrice: h.current_price,
                prevClosePrice: prevClose,
                dailyChangePercent,
                value: currentValue,
                gain,
                gainPercent,
                realizedGain: cb.realizedGain,
                realizedGainPercent,
                realizedCostBasis: cb.realizedCostBasis,
                dividendYield: h.dividend_yield,
                totalDividendsReceived: dividendsMap[h.symbol] || 0,
                totalCommission: h.total_commission,
                currency: h.currency || 'USD',
                sector: h.sector || null,
                country: h.country || null,
                asset_class: h.asset_class || null
            };
        });

        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// All portfolios overview (summary table)
router.get('/overview', authenticate, async (req, res) => {
    try {
        const userIds = await getAllowedUserIds(req.user);
        let portfolioResult;
        if (userIds === null) {
            portfolioResult = await pool.query(
                'SELECT id, name, currency FROM portfolios ORDER BY created_at DESC'
            );
        } else {
            const ph = userIds.map((_, i) => `$${i + 1}`).join(',');
            portfolioResult = await pool.query(
                `SELECT id, name, currency FROM portfolios WHERE user_id IN (${ph}) ORDER BY created_at DESC`,
                userIds
            );
        }
        const portfolioList = portfolioResult.rows;
        const portfolioIds = portfolioList.map(p => p.id);
        if (portfolioIds.length === 0) return res.json([]);

        const ph = portfolioIds.map((_, i) => `$${i + 1}`).join(',');

        // Cash balance per portfolio from cash_entries
        const cashResult = await pool.query(`
            SELECT portfolio_id,
                   COALESCE(SUM(CASE WHEN type='deposit' THEN amount ELSE -amount END), 0) AS balance
            FROM cash_entries
            WHERE portfolio_id IN (${ph})
            GROUP BY portfolio_id
        `, portfolioIds);
        const cashMap = {};
        cashResult.rows.forEach(r => { cashMap[r.portfolio_id] = parseFloat(r.balance) || 0; });

        // All buy/sell transactions ordered chronologically (for running cost basis)
        const txResult = await pool.query(`
            SELECT portfolio_id, symbol, type, shares, price, commission
            FROM transactions
            WHERE portfolio_id IN (${ph}) AND type IN ('buy', 'sell')
            ORDER BY portfolio_id, symbol, date ASC, id ASC
        `, portfolioIds);

        // Current and prev-close prices per (portfolio_id, symbol)
        const priceResult = await pool.query(`
            SELECT portfolio_id, symbol,
                   MAX(current_price) as current_price,
                   MAX(COALESCE(prev_close_price, 0)) as prev_close_price
            FROM transactions
            WHERE portfolio_id IN (${ph}) AND type IN ('buy', 'sell')
            GROUP BY portfolio_id, symbol
        `, portfolioIds);

        const priceMap = {};
        priceResult.rows.forEach(r => {
            if (!priceMap[r.portfolio_id]) priceMap[r.portfolio_id] = {};
            priceMap[r.portfolio_id][r.symbol] = {
                currentPrice: parseFloat(r.current_price) || 0,
                prevClosePrice: parseFloat(r.prev_close_price) || 0,
            };
        });

        // Running average cost basis per (portfolio_id, symbol)
        const basisMap = {};
        txResult.rows.forEach(tx => {
            const pid = tx.portfolio_id;
            if (!basisMap[pid]) basisMap[pid] = {};
            if (!basisMap[pid][tx.symbol]) basisMap[pid][tx.symbol] = { totalCost: 0, totalShares: 0, realizedGain: 0, realizedCostBasis: 0 };
            const b = basisMap[pid][tx.symbol];
            const shares = parseFloat(tx.shares) || 0;
            const price = parseFloat(tx.price) || 0;
            const commission = parseFloat(tx.commission) || 0;

            if (tx.type === 'buy') {
                b.totalCost += shares * price + commission;
                b.totalShares += shares;
            } else {
                const avgCost = b.totalShares > 0 ? b.totalCost / b.totalShares : 0;
                const costOfSold = shares * avgCost;
                b.realizedGain += (shares * price - commission) - costOfSold;
                b.realizedCostBasis += costOfSold;
                b.totalCost -= costOfSold;
                b.totalShares -= shares;
                if (b.totalShares < 0.0001) { b.totalCost = 0; b.totalShares = 0; }
            }
        });

        const overview = portfolioList.map(portfolio => {
            const pid = portfolio.id;
            const symbols = basisMap[pid] || {};
            const prices = priceMap[pid] || {};
            const cashBalance = cashMap[pid] || 0;
            let costBasis = 0, marketValue = 0, dayChange = 0;
            let realizedGain = 0, realizedCostBasis = 0;
            let symbolCount = 0;

            Object.entries(symbols).forEach(([symbol, b]) => {
                realizedGain += b.realizedGain;
                realizedCostBasis += b.realizedCostBasis;
                if (b.totalShares > 0.0001) {
                    symbolCount++;
                    const p = prices[symbol] || { currentPrice: 0, prevClosePrice: 0 };
                    costBasis += b.totalCost;
                    marketValue += b.totalShares * p.currentPrice;
                    const prevClose = p.prevClosePrice > 0 ? p.prevClosePrice : p.currentPrice;
                    dayChange += b.totalShares * (p.currentPrice - prevClose);
                }
            });

            marketValue += cashBalance;
            const hasData = symbolCount > 0 || Object.keys(symbols).length > 0 || cashBalance > 0;
            const unrealizedGain = marketValue - costBasis - cashBalance;
            const unrealizedGainPct = costBasis > 0 ? (unrealizedGain / costBasis) * 100 : 0;
            const prevMarketValue = marketValue - dayChange;
            const dayChangePct = prevMarketValue > 0 ? (dayChange / prevMarketValue) * 100 : 0;
            const realizedGainPct = realizedCostBasis > 0 ? (realizedGain / realizedCostBasis) * 100 : 0;

            return {
                id: portfolio.id,
                name: portfolio.name,
                currency: portfolio.currency || 'USD',
                cashBalance,
                symbolCount,
                costBasis: symbolCount > 0 ? costBasis : null,
                marketValue: hasData ? marketValue : null,
                dayChange: symbolCount > 0 ? dayChange : null,
                dayChangePct: symbolCount > 0 ? dayChangePct : null,
                unrealizedGain: symbolCount > 0 ? unrealizedGain : null,
                unrealizedGainPct: symbolCount > 0 ? unrealizedGainPct : null,
                realizedGain: hasData ? realizedGain : null,
                realizedGainPct: hasData ? realizedGainPct : null,
            };
        });

        res.json(overview);
    } catch (error) {
        console.error('Portfolio overview error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============ CASH ENTRIES ============

// Get cash entries for a portfolio
router.get('/:id/cash', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.id);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });
        if (!(await checkPortfolioAccess(req.user, portfolioId))) return res.status(403).json({ error: 'Access denied' });
        const result = await pool.query(
            `SELECT id, date, type, amount, note FROM cash_entries
             WHERE portfolio_id = $1 ORDER BY date DESC, id DESC`,
            [portfolioId]
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Add a cash entry
router.post('/:id/cash', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.id);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });
        if (!(await checkPortfolioAccess(req.user, portfolioId))) return res.status(403).json({ error: 'Access denied' });
        const { date, type, amount, note } = req.body;
        if (!date || !amount) return res.status(400).json({ error: 'Date and amount are required' });
        if (!['deposit', 'withdrawal'].includes(type)) return res.status(400).json({ error: 'Type must be deposit or withdrawal' });
        const result = await pool.query(
            `INSERT INTO cash_entries (portfolio_id, date, type, amount, note)
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [portfolioId, date, type, parseFloat(amount), note || null]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Delete a cash entry
router.delete('/:id/cash/:entryId', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.id);
        const entryId = parseInt(req.params.entryId);
        if (isNaN(portfolioId) || isNaN(entryId)) return res.status(400).json({ error: 'Invalid ID' });
        if (!(await checkPortfolioAccess(req.user, portfolioId))) return res.status(403).json({ error: 'Access denied' });
        await pool.query('DELETE FROM cash_entries WHERE id = $1 AND portfolio_id = $2', [entryId, portfolioId]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ INVESTED ENTRIES (global, all portfolios) ============

// Get invested entries (optional ?portfolio_id=X filter)
router.get('/invested-entries', authenticate, async (req, res) => {
    try {
        const pid = req.query.portfolio_id ? parseInt(req.query.portfolio_id) : null;
        let result;
        if (pid) {
            // Return entries for this portfolio OR entries with no portfolio (global)
            result = await pool.query(
                `SELECT ie.id, ie.date, ie.amount, ie.note, ie.portfolio_id, p.name AS portfolio_name
                 FROM invested_entries ie
                 LEFT JOIN portfolios p ON p.id = ie.portfolio_id
                 WHERE ie.portfolio_id = $1 OR ie.portfolio_id IS NULL
                 ORDER BY ie.date DESC, ie.id DESC`,
                [pid]
            );
        } else {
            result = await pool.query(
                `SELECT ie.id, ie.date, ie.amount, ie.note, ie.portfolio_id, p.name AS portfolio_name
                 FROM invested_entries ie
                 LEFT JOIN portfolios p ON p.id = ie.portfolio_id
                 ORDER BY ie.date DESC, ie.id DESC`
            );
        }
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Add an invested entry
router.post('/invested-entries', authenticate, async (req, res) => {
    try {
        const { date, amount, note, portfolio_id } = req.body;
        if (!date || !amount) return res.status(400).json({ error: 'Date and amount are required' });
        const pid = portfolio_id ? parseInt(portfolio_id) : null;
        const result = await pool.query(
            `INSERT INTO invested_entries (date, amount, note, portfolio_id) VALUES ($1, $2, $3, $4)
             RETURNING id, date, amount, note, portfolio_id`,
            [date, parseFloat(amount), note || null, pid]
        );
        // Attach portfolio name
        let row = result.rows[0];
        if (pid) {
            const pRes = await pool.query('SELECT name FROM portfolios WHERE id = $1', [pid]);
            row.portfolio_name = pRes.rows[0]?.name || null;
        } else {
            row.portfolio_name = null;
        }
        res.status(201).json(row);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Update an invested entry
router.put('/invested-entries/:entryId', authenticate, async (req, res) => {
    try {
        const entryId = parseInt(req.params.entryId);
        if (isNaN(entryId)) return res.status(400).json({ error: 'Invalid entry ID' });
        const { date, amount, note, portfolio_id } = req.body;
        if (!date || !amount) return res.status(400).json({ error: 'Date and amount are required' });
        const pid = portfolio_id ? parseInt(portfolio_id) : null;
        const result = await pool.query(
            `UPDATE invested_entries SET date=$1, amount=$2, note=$3, portfolio_id=$4
             WHERE id=$5 RETURNING id, date, amount, note, portfolio_id`,
            [date, parseFloat(amount), note || null, pid, entryId]
        );
        if (!result.rows[0]) return res.status(404).json({ error: 'Entry not found' });
        let row = result.rows[0];
        if (pid) {
            const pRes = await pool.query('SELECT name FROM portfolios WHERE id = $1', [pid]);
            row.portfolio_name = pRes.rows[0]?.name || null;
        } else {
            row.portfolio_name = null;
        }
        res.json(row);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Delete an invested entry
router.delete('/invested-entries/:entryId', authenticate, async (req, res) => {
    try {
        const entryId = parseInt(req.params.entryId);
        if (isNaN(entryId)) return res.status(400).json({ error: 'Invalid entry ID' });
        await pool.query('DELETE FROM invested_entries WHERE id = $1', [entryId]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get portfolio by ID
router.get('/:id', authenticate, async (req, res) => {
    try {
        if (!(await checkPortfolioAccess(req.user, req.params.id))) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const result = await pool.query('SELECT * FROM portfolios WHERE id = $1', [req.params.id]);
        const portfolio = result.rows[0];
        if (!portfolio) return res.status(404).json({ error: 'Portfolio not found' });
        res.json(portfolio);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Create portfolio
router.post('/', authenticate, async (req, res) => {
    try {
        const { name, currency, cash_balance } = req.body;
        if (!name) return res.status(400).json({ error: 'Name is required' });
        const insertResult = await pool.query(
            'INSERT INTO portfolios (name, currency, user_id, cash_balance) VALUES ($1, $2, $3, $4) RETURNING id',
            [name, currency || 'USD', req.user.id, parseFloat(cash_balance) || 0]
        );
        const portfolio = (await pool.query('SELECT * FROM portfolios WHERE id = $1', [insertResult.rows[0].id])).rows[0];
        res.status(201).json(portfolio);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Update portfolio
router.put('/:id', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.id);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });
        const allowed = await checkPortfolioAccess(req.user, portfolioId);
        if (!allowed) return res.status(403).json({ error: 'Access denied' });

        const { name, currency, cash_balance } = req.body;
        if (!name) return res.status(400).json({ error: 'Name is required' });
        await pool.query(
            'UPDATE portfolios SET name = $1, currency = COALESCE($2, currency), cash_balance = COALESCE($3, cash_balance) WHERE id = $4',
            [name, currency, cash_balance !== undefined ? parseFloat(cash_balance) || 0 : null, portfolioId]
        );
        const portfolio = (await pool.query('SELECT * FROM portfolios WHERE id = $1', [portfolioId])).rows[0];
        res.json(portfolio);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update portfolio' });
    }
});

// Delete portfolio
router.delete('/:id', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.id);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });
        const allowed = await checkPortfolioAccess(req.user, portfolioId);
        if (!allowed) return res.status(403).json({ error: 'Access denied' });

        await pool.query('DELETE FROM portfolio_snapshots WHERE portfolio_id = $1', [portfolioId]);
        await pool.query('DELETE FROM portfolios WHERE id = $1', [portfolioId]);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete portfolio' });
    }
});

// Get portfolio holdings
router.get('/:id/holdings', authenticate, async (req, res) => {
    try {
        if (!await checkPortfolioAccess(req.user, req.params.id)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const includeSold = req.query.includeSold === 'true';
        const [holdings, divData, costBasisMap] = await Promise.all([
            getHoldings(req.params.id, includeSold),
            getDividendsReceived(req.params.id),
            computeRunningCostBasis(req.params.id),
        ]);
        const dividendsMap = {};
        divData.forEach(d => { dividendsMap[d.symbol] = d.total_dividends; });

        const result = holdings.map(h => {
            const shares = parseFloat(h.total_bought) - parseFloat(h.total_sold);
            const cb = costBasisMap[h.symbol] || { totalCost: 0, totalShares: 0, realizedGain: 0, realizedCostBasis: 0 };
            const avgCost = cb.totalShares > 0 ? cb.totalCost / cb.totalShares : 0;
            const currentValue = shares * h.current_price;
            const totalCostForShares = cb.totalCost;
            const gain = currentValue - totalCostForShares;
            const gainPercent = totalCostForShares > 0 ? (gain / totalCostForShares) * 100 : 0;
            const prevClose = parseFloat(h.prev_close_price) || h.current_price;
            const dailyChangePercent = prevClose > 0 ? ((h.current_price - prevClose) / prevClose) * 100 : 0;
            const realizedGainPercent = cb.realizedCostBasis > 0 ? (cb.realizedGain / cb.realizedCostBasis) * 100 : 0;

            return {
                symbol: h.symbol,
                name: h.name,
                shares,
                avgCost,
                currentPrice: h.current_price,
                prevClosePrice: prevClose,
                dailyChangePercent,
                value: currentValue,
                gain,
                gainPercent,
                realizedGain: cb.realizedGain,
                realizedGainPercent,
                realizedCostBasis: cb.realizedCostBasis,
                dividendYield: h.dividend_yield,
                totalDividendsReceived: dividendsMap[h.symbol] || 0,
                totalCommission: h.total_commission,
                currency: h.currency || 'USD',
                sector: h.sector || null,
                country: h.country || null,
                asset_class: h.asset_class || null
            };
        });

        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Holdings performance by period (fetches Yahoo Finance price history for each symbol)
router.get('/:id/holdings-performance', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const period = req.query.period || 'all';

        const holdings = await getHoldings(portfolioId === 'all' ? 'all' : portfolioId);
        const activeHoldings = holdings.filter(h => (h.total_bought - h.total_sold) > 0.0001);

        if (activeHoldings.length === 0) return res.json([]);

        // Get dividends per symbol
        const divWhere = isAll ? "WHERE type = 'dividend'" : "WHERE portfolio_id = $1 AND type = 'dividend'";
        const divParams = isAll ? [] : [portfolioId];
        const divResult = await pool.query(
            `SELECT symbol, SUM(price) as total_dividends FROM transactions ${divWhere} GROUP BY symbol`,
            divParams
        );
        const dividendsMap = {};
        divResult.rows.forEach(d => { dividendsMap[d.symbol] = parseFloat(d.total_dividends) || 0; });

        const rangeMap = {
            '1d':  { range: '5d',  interval: '1d' },
            '7d':  { range: '7d',  interval: '1d' },
            '1m':  { range: '1mo', interval: '1d' },
            '3m':  { range: '3mo', interval: '1d' },
            '6m':  { range: '6mo', interval: '1d' },
            'ytd': { range: 'ytd', interval: '1d' },
            '1y':  { range: '1y',  interval: '1d' },
            '5y':  { range: '5y',  interval: '1wk' },
            'all': { range: 'max', interval: '1mo' }
        };
        const { range, interval } = rangeMap[period] || rangeMap['all'];

        const batchSize = 5;
        const symbols = activeHoldings.map(h => h.symbol);

        // perfMap[symbol] = { changePct, priceDiff }
        const perfMap = {};
        for (let i = 0; i < symbols.length; i += batchSize) {
            const batch = symbols.slice(i, i + batchSize);
            await Promise.all(batch.map(async (symbol) => {
                try {
                    const resp = await fetchWithTimeout(
                        `${YAHOO_QUOTE}/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`,
                        { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }
                    );
                    const data = await resp.json();
                    const result = data.chart?.result?.[0];
                    if (!result) return;

                    if (period === '1d') {
                        const meta = result.meta || {};
                        const current = meta.regularMarketPrice || 0;
                        const prevClose = meta.previousClose || meta.chartPreviousClose || current;
                        perfMap[symbol] = {
                            changePct: prevClose > 0 ? ((current - prevClose) / prevClose) * 100 : 0,
                            priceDiff: current - prevClose
                        };
                    } else {
                        const closes = result.indicators?.quote?.[0]?.close || [];
                        const valid = closes.filter(c => c != null);
                        if (valid.length < 2) return;
                        const first = valid[0];
                        const last = valid[valid.length - 1];
                        perfMap[symbol] = {
                            changePct: first > 0 ? ((last - first) / first) * 100 : 0,
                            priceDiff: last - first
                        };
                    }
                } catch (e) { /* skip */ }
            }));
        }

        const results = activeHoldings.map(h => {
            const shares = parseFloat(h.total_bought) - parseFloat(h.total_sold);
            const avgCost = parseFloat(h.total_cost) / parseFloat(h.total_bought);
            const currentPrice = parseFloat(h.current_price) || 0;
            const currentValue = shares * currentPrice;
            const costBasis = shares * avgCost;
            const perf = perfMap[h.symbol] || { changePct: 0, priceDiff: 0 };

            return {
                symbol: h.symbol,
                name: h.name || h.symbol,
                changePct: parseFloat(perf.changePct.toFixed(2)),
                changeAbs: parseFloat((shares * perf.priceDiff).toFixed(2)),
                capitalGain: parseFloat((currentValue - costBasis).toFixed(2)),
                dividendsReceived: parseFloat((dividendsMap[h.symbol] || 0).toFixed(2)),
                commissions: parseFloat((parseFloat(h.total_commission) || 0).toFixed(2))
            };
        });

        res.json(results);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get portfolio stats
router.get('/:id/stats', authenticate, async (req, res) => {
    try {
        if (!await checkPortfolioAccess(req.user, req.params.id)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        res.json(await computePortfolioStats(req.params.id));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get portfolio value history (for Growth chart)
router.get('/:id/history', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const period = req.query.period || '1y';
        const fromDate = req.query.from;
        const toDate = req.query.to;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        let dateFilter = '';
        if (fromDate && /^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
            dateFilter = `AND date >= '${fromDate}'`;
            if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
                dateFilter += ` AND date <= '${toDate}'`;
            }
        } else {
            switch (period) {
                case '7d':  dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '7 days', 'YYYY-MM-DD')"; break;
                case '1m':  dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '1 month', 'YYYY-MM-DD')"; break;
                case '3m':  dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '3 months', 'YYYY-MM-DD')"; break;
                case '6m':  dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '6 months', 'YYYY-MM-DD')"; break;
                case 'ytd': dateFilter = "AND date >= TO_CHAR(DATE_TRUNC('year', CURRENT_DATE), 'YYYY-MM-DD')"; break;
                case '1y':  dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '1 year', 'YYYY-MM-DD')"; break;
                case '5y':  dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '5 years', 'YYYY-MM-DD')"; break;
                case 'all': dateFilter = ''; break;
                default:    dateFilter = "AND date >= TO_CHAR(CURRENT_DATE - INTERVAL '1 year', 'YYYY-MM-DD')";
            }
        }

        let snapshots;
        if (isAll) {
            const result = await pool.query(`
                SELECT date,
                    SUM(total_value) as total_value,
                    SUM(total_invested) as total_invested,
                    SUM(total_dividends) as total_dividends
                FROM portfolio_snapshots
                WHERE id IN (
                    SELECT MAX(id) FROM portfolio_snapshots
                    WHERE 1=1 ${dateFilter}
                    GROUP BY portfolio_id, date
                )
                GROUP BY date
                ORDER BY date
            `);
            snapshots = result.rows;
        } else {
            const result = await pool.query(`
                SELECT date, total_value, total_invested, total_dividends
                FROM portfolio_snapshots
                WHERE portfolio_id = $1 AND id IN (
                    SELECT MAX(id) FROM portfolio_snapshots
                    WHERE portfolio_id = $1 ${dateFilter}
                    GROUP BY date
                )
                ORDER BY date
            `, [portfolioId]);
            snapshots = result.rows;
        }

        res.json(snapshots);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Save portfolio snapshot (called after price refresh)
router.post('/:id/snapshot', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        if (!await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const today = new Date().toISOString().split('T')[0];
        const stats = await computePortfolioStats(portfolioId);

        await pool.query(`DELETE FROM portfolio_snapshots WHERE portfolio_id = $1 AND date = $2`, [portfolioId, today]);
        await pool.query(
            `INSERT INTO portfolio_snapshots (portfolio_id, total_value, total_invested, total_dividends, date) VALUES ($1, $2, $3, $4, $5)`,
            [portfolioId, stats.totalValue, stats.totalInvested, stats.totalDividendsReceived, today]
        );

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Backfill historical monthly snapshots from Yahoo Finance price history
router.post('/:id/backfill-snapshots', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const params = isAll ? [] : [parseInt(portfolioId)];
        const portfolioFilter = isAll ? '' : 'AND portfolio_id = $1';

        // Get all portfolios in scope
        let portfolioIds;
        if (isAll) {
            const pr = await pool.query('SELECT id FROM portfolios');
            portfolioIds = pr.rows.map(r => r.id);
        } else {
            portfolioIds = [parseInt(portfolioId)];
        }

        // Get all buy/sell transactions for these portfolios
        const txResult = await pool.query(`
            SELECT portfolio_id, symbol, type, shares, price, date, commission
            FROM transactions
            WHERE type IN ('buy','sell') ${portfolioFilter}
            ORDER BY date ASC
        `, params);
        const allTx = txResult.rows;

        if (allTx.length === 0) return res.json({ inserted: 0, message: 'No transactions' });

        // Get unique symbols
        const uniqueSymbols = [...new Set(allTx.map(t => t.symbol))];

        // Fetch DAILY historical prices from Yahoo Finance (more reliable than monthly bars)
        // Map: symbol → Map<YYYY-MM → last close price in that month>
        const priceHistory = {};
        const batchSize = 5;
        for (let i = 0; i < uniqueSymbols.length; i += batchSize) {
            const batch = uniqueSymbols.slice(i, i + batchSize);
            await Promise.all(batch.map(async (symbol) => {
                try {
                    const resp = await fetchWithTimeout(
                        `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=max`,
                        { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }
                    );
                    const data = await resp.json();
                    const result = data.chart?.result?.[0];
                    if (!result) return;
                    const timestamps = result.timestamp || [];
                    const adjCloses = result.indicators?.adjclose?.[0]?.adjclose || [];
                    const rawCloses = result.indicators?.quote?.[0]?.close || [];
                    const map = new Map();
                    timestamps.forEach((ts, idx) => {
                        // Prefer adjclose (split-adjusted), fall back to close
                        const c = adjCloses[idx] ?? rawCloses[idx];
                        if (c == null) return;
                        // Use UTC methods to avoid timezone-shifting the date
                        const d = new Date(ts * 1000);
                        const key = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
                        // Overwrite: later dates in the same month win → month-end price
                        map.set(key, c);
                    });
                    priceHistory[symbol] = map;
                } catch (e) { /* skip */ }
            }));
        }

        // Determine month range: first tx month → current month
        const firstDate = allTx[0].date.substring(0, 7);
        const today = new Date();
        const endKey = today.getUTCFullYear() + '-' + String(today.getUTCMonth() + 1).padStart(2, '0');

        // Build list of all months
        const months = [];
        let cur = new Date(firstDate + '-02T00:00:00Z'); // mid-month UTC to avoid DST edge cases
        const end = new Date(endKey + '-02T00:00:00Z');
        while (cur <= end) {
            months.push(cur.getUTCFullYear() + '-' + String(cur.getUTCMonth() + 1).padStart(2, '0'));
            cur.setUTCMonth(cur.getUTCMonth() + 1);
        }

        // For each portfolio, compute monthly portfolio values
        let inserted = 0;
        for (const pid of portfolioIds) {
            // Delete previously backfilled snapshots (total_invested = 0 marks backfilled rows)
            // Keep the real daily snapshot (total_invested > 0) from Refresh Prices
            await pool.query(
                `DELETE FROM portfolio_snapshots WHERE portfolio_id = $1 AND total_invested = 0`,
                [pid]
            );

            const pidTx = allTx.filter(t => t.portfolio_id === pid);
            const holdings = {}; // symbol → { totalCost, totalShares }
            let txIdx = 0;

            for (const month of months) {
                const monthEnd = month + '-31'; // inclusive upper bound for this month's transactions

                // Apply all transactions in this month
                while (txIdx < pidTx.length && pidTx[txIdx].date.substring(0, 7) <= month) {
                    const t = pidTx[txIdx++];
                    if (!holdings[t.symbol]) holdings[t.symbol] = { totalCost: 0, totalShares: 0 };
                    if (t.type === 'buy') {
                        holdings[t.symbol].totalCost += parseFloat(t.shares) * parseFloat(t.price);
                        holdings[t.symbol].totalShares += parseFloat(t.shares);
                    } else if (t.type === 'sell') {
                        const h = holdings[t.symbol];
                        const avgCost = h.totalShares > 0 ? h.totalCost / h.totalShares : 0;
                        h.totalCost -= avgCost * parseFloat(t.shares);
                        h.totalShares -= parseFloat(t.shares);
                        if (h.totalShares < 0.0001) { h.totalShares = 0; h.totalCost = 0; }
                    }
                }

                // Compute total value using month-end prices
                let totalValue = 0;
                let hasPrice = false;
                for (const [symbol, h] of Object.entries(holdings)) {
                    if (h.totalShares < 0.0001) continue;
                    const priceMap = priceHistory[symbol];
                    if (!priceMap) continue;
                    // Try current month, then look back up to 3 months for last known price
                    let price = null;
                    for (let back = 0; back <= 3; back++) {
                        const d = new Date(month + '-02T00:00:00Z');
                        d.setUTCMonth(d.getUTCMonth() - back);
                        const k = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
                        if (priceMap.has(k)) { price = priceMap.get(k); break; }
                    }
                    if (price != null) { totalValue += h.totalShares * price; hasPrice = true; }
                }

                if (!hasPrice || totalValue <= 0) continue;

                // Use the last day of the month as snapshot date (UTC)
                const snapDate = new Date(month + '-02T00:00:00Z');
                snapDate.setUTCMonth(snapDate.getUTCMonth() + 1);
                snapDate.setUTCDate(0); // day 0 of next month = last day of current month
                const dateStr = snapDate.toISOString().split('T')[0];

                // Only insert if no snapshot exists for this month already
                const existing = await pool.query(
                    `SELECT id FROM portfolio_snapshots WHERE portfolio_id = $1 AND LEFT(date, 7) = $2 LIMIT 1`,
                    [pid, month]
                );
                if (existing.rows.length > 0) continue;

                await pool.query(
                    `INSERT INTO portfolio_snapshots (portfolio_id, total_value, total_invested, total_dividends, date) VALUES ($1, $2, $3, $4, $5)`,
                    [pid, totalValue, 0, 0, dateStr]
                );
                inserted++;
            }
        }

        res.json({ inserted, message: `Backfilled ${inserted} monthly snapshots` });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get dividend analytics
router.get('/:id/dividend-analytics', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const whereClause = isAll ? "WHERE type = 'dividend'" : "WHERE portfolio_id = $1 AND type = 'dividend'";
        const params = isAll ? [] : [portfolioId];

        const monthlyResult = await pool.query(`
            SELECT
                LEFT(date, 7) as month,
                SUM(price) as total,
                COUNT(*) as payments
            FROM transactions
            ${whereClause}
            GROUP BY LEFT(date, 7)
            ORDER BY month
        `, params);

        const bySymbolResult = await pool.query(`
            SELECT
                symbol,
                MAX(name) as name,
                SUM(price) as total_received,
                COUNT(*) as payment_count,
                MIN(date) as first_payment,
                MAX(date) as last_payment
            FROM transactions
            ${whereClause}
            GROUP BY symbol
            ORDER BY total_received DESC
        `, params);

        const monthlyBySymbolResult = await pool.query(`
            SELECT
                LEFT(date, 7) as month,
                symbol,
                SUM(price) as total
            FROM transactions
            ${whereClause}
            GROUP BY LEFT(date, 7), symbol
            ORDER BY month, total DESC
        `, params);

        const yearlyResult = await pool.query(`
            SELECT
                LEFT(date, 4) as year,
                SUM(price) as total,
                COUNT(*) as payments
            FROM transactions
            ${whereClause}
            GROUP BY LEFT(date, 4)
            ORDER BY year
        `, params);

        const yearlyDividends = yearlyResult.rows;
        const bySymbol = bySymbolResult.rows;

        const divGrowth = [];
        for (let i = 1; i < yearlyDividends.length; i++) {
            const prev = parseFloat(yearlyDividends[i - 1].total);
            const curr = parseFloat(yearlyDividends[i].total);
            divGrowth.push({
                year: yearlyDividends[i].year,
                growth: prev > 0 ? ((curr - prev) / prev) * 100 : 0,
                total: curr
            });
        }

        const holdings = await getHoldings(portfolioId);
        const holdingsDivInfo = holdings.map(h => {
            const shares = h.total_bought - h.total_sold;
            const value = shares * h.current_price;
            const annualDiv = (h.dividend_yield / 100) * value;
            const symbolDiv = bySymbol.find(d => d.symbol === h.symbol);
            return {
                symbol: h.symbol,
                name: h.name,
                shares,
                value,
                dividendYield: h.dividend_yield,
                annualDividend: annualDiv,
                totalReceived: symbolDiv ? parseFloat(symbolDiv.total_received) : 0
            };
        }).filter(h => h.dividendYield > 0 || h.totalReceived > 0);

        const totalAnnual = holdingsDivInfo.reduce((sum, h) => sum + h.annualDividend, 0);
        const totalReceived = bySymbol.reduce((sum, d) => sum + parseFloat(d.total_received), 0);
        const totalValue = holdings.reduce((sum, h) => sum + (h.total_bought - h.total_sold) * h.current_price, 0);
        const totalCost = holdings.reduce((sum, h) => {
            const shares = h.total_bought - h.total_sold;
            return sum + shares * (h.total_cost / h.total_bought);
        }, 0);

        res.json({
            monthly: monthlyResult.rows,
            monthlyBySymbol: monthlyBySymbolResult.rows,
            bySymbol,
            yearly: yearlyDividends,
            growth: divGrowth,
            holdings: holdingsDivInfo,
            summary: {
                totalAnnualProjected: totalAnnual,
                monthlyProjected: totalAnnual / 12,
                totalReceived,
                portfolioYield: totalValue > 0 ? (totalAnnual / totalValue) * 100 : 0,
                yieldOnCost: totalCost > 0 ? (totalAnnual / totalCost) * 100 : 0,
                paymentCount: bySymbol.reduce((sum, d) => sum + parseInt(d.payment_count), 0),
                avgGrowth: divGrowth.length > 0 ? divGrowth.reduce((sum, g) => sum + g.growth, 0) / divGrowth.length : 0
            }
        });
    } catch (error) {
        console.error('Dividend analytics error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get diversification data
router.get('/:id/diversification', authenticate, async (req, res) => {
    try {
        const isAll = req.params.id === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, req.params.id)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const holdings = await getHoldings(isAll ? 'all' : req.params.id);

        // Fetch and store sectors for any equity symbols that are missing one
        const missingSymbols = holdings.filter(h => !h.sector || !h.country).map(h => h.symbol);

        const fetchedSectors = {};
        const fetchedCountries = {};
        if (missingSymbols.length > 0) {
            // Yahoo Finance requires a crumb + cookie since 2024
            let crumb = null;
            let cookieHeader = null;
            try {
                const cookieRes = await fetchWithTimeout('https://fc.yahoo.com/', {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
                });
                const rawCookies = cookieRes.headers.getSetCookie?.() || [];
                cookieHeader = rawCookies.map(c => c.split(';')[0]).join('; ');

                const crumbRes = await fetchWithTimeout('https://query2.finance.yahoo.com/v1/test/getcrumb', {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                        'Cookie': cookieHeader
                    }
                });
                crumb = await crumbRes.text();
                console.log('[sectors] got crumb:', crumb?.substring(0, 20));
            } catch (e) {
                console.error('[sectors] crumb fetch failed:', e.message);
            }

            if (crumb) {
                const YAHOO_SUMMARY = 'https://query2.finance.yahoo.com/v10/finance/quoteSummary';
                await Promise.all(missingSymbols.map(async (symbol) => {
                    try {
                        const response = await fetchWithTimeout(
                            `${YAHOO_SUMMARY}/${encodeURIComponent(symbol)}?modules=assetProfile&formatted=false&crumb=${encodeURIComponent(crumb)}`,
                            {
                                headers: {
                                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                                    'Cookie': cookieHeader
                                }
                            }
                        );
                        const text = await response.text();
                        let data;
                        try { data = JSON.parse(text); } catch { return; }
                        const profile = data.quoteSummary?.result?.[0]?.assetProfile;
                        if (profile?.sector) fetchedSectors[symbol] = profile.sector;
                        if (profile?.country) fetchedCountries[symbol] = profile.country;
                    } catch (e) { /* non-fatal */ }
                }));
            }

            // Persist fetched metadata to DB
            const toSave = new Set([...Object.keys(fetchedSectors), ...Object.keys(fetchedCountries)]);
            if (toSave.size > 0) {
                await Promise.all([...toSave].map(symbol =>
                    pool.query(
                        `UPDATE transactions
                         SET sector  = COALESCE($1, sector),
                             country = COALESCE($2, country)
                         WHERE symbol = $3 AND (sector IS NULL OR country IS NULL)`,
                        [fetchedSectors[symbol] || null, fetchedCountries[symbol] || null, symbol]
                    )
                ));
                console.log('[sectors] saved', toSave.size, 'symbols to DB');
            }
        }

        const sectors = {};
        const topHoldings = [];

        holdings.forEach(h => {
            const shares = h.total_bought - h.total_sold;
            const value = shares * h.current_price;
            const sector  = h.sector   || fetchedSectors[h.symbol]  || 'Other';
            const country = h.country  || fetchedCountries[h.symbol] || null;
            sectors[sector] = (sectors[sector] || 0) + value;
            topHoldings.push({ symbol: h.symbol, name: h.name, value, sector, country });
        });

        topHoldings.sort((a, b) => b.value - a.value);

        res.json({
            sectors,
            topHoldings: topHoldings.slice(0, 15),
            assetTypes: { 'Stocks': 100 },
            regions: { 'US': 95, 'Canada': 5 }
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// CSV Import
router.post('/:id/import-csv', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        if (!await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const { trades } = req.body;

        if (!trades || !Array.isArray(trades) || trades.length === 0) {
            return res.status(400).json({ error: 'No trades provided' });
        }

        const client = await pool.connect();
        let imported = 0;
        try {
            await client.query('BEGIN');
            for (const trade of trades) {
                if (!trade.symbol || !trade.type || !trade.price || !trade.date) continue;
                await client.query(
                    `INSERT INTO transactions (portfolio_id, type, symbol, name, shares, price, current_price, dividend_yield, commission, date)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                    [
                        portfolioId,
                        trade.type.toLowerCase(),
                        trade.symbol.toUpperCase(),
                        trade.name || trade.symbol.toUpperCase(),
                        trade.shares || null,
                        trade.price,
                        trade.current_price || trade.price,
                        trade.dividend_yield || 0,
                        trade.commission || 0,
                        trade.date
                    ]
                );
                imported++;
            }
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }

        res.json({ success: true, imported });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Export portfolio data
router.get('/:id/export', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        let transactions;
        if (isAll) {
            transactions = (await pool.query('SELECT * FROM transactions ORDER BY date DESC')).rows;
        } else {
            transactions = (await pool.query('SELECT * FROM transactions WHERE portfolio_id = $1 ORDER BY date DESC', [portfolioId])).rows;
        }

        res.json({
            exportDate: new Date().toISOString(),
            transactions: transactions.map(t => ({
                date: t.date,
                type: t.type,
                symbol: t.symbol,
                name: t.name,
                shares: t.shares,
                price: t.price,
                commission: t.commission,
                total: t.type === 'dividend' ? t.price : (t.shares * t.price + t.commission)
            }))
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ AUTO-UPDATE: Prices + Dividends ============

const YAHOO_QUOTE = 'https://query1.finance.yahoo.com/v8/finance/chart';

router.post('/:id/auto-update', authenticate, async (req, res) => {
    try {
        const portfolioId = req.params.id;
        const isAll = portfolioId === 'all';
        if (!isAll && !await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const params = isAll ? [] : [parseInt(portfolioId)];
        const portfolioFilter = isAll ? '' : 'AND portfolio_id = $1';

        const allSymbolResult = await pool.query(`
            SELECT symbol, MAX(name) as name, portfolio_id,
                SUM(CASE WHEN type = 'buy' THEN shares ELSE 0 END) as total_bought,
                SUM(CASE WHEN type = 'sell' THEN shares ELSE 0 END) as total_sold,
                MIN(CASE WHEN type = 'buy' THEN date END) as first_buy_date,
                MAX(date) as last_trade_date
            FROM transactions
            WHERE type IN ('buy', 'sell') ${portfolioFilter}
            GROUP BY symbol, portfolio_id
        `, params);

        const allSymbolRows = allSymbolResult.rows;

        if (allSymbolRows.length === 0) {
            return res.json({ pricesUpdated: 0, dividendsAdded: 0, message: 'No holdings to update' });
        }

        const holdingRows = allSymbolRows.filter(h => (h.total_bought - h.total_sold) > 0.0001);
        const uniqueSymbols = [...new Set(allSymbolRows.map(h => h.symbol))];
        let pricesUpdated = 0;
        let dividendsAdded = 0;
        const errors = [];

        // Fetch quotes from Yahoo Finance
        const quoteResults = {};
        const batchSize = 5;
        for (let i = 0; i < uniqueSymbols.length; i += batchSize) {
            const batch = uniqueSymbols.slice(i, i + batchSize);
            await Promise.all(batch.map(async (symbol) => {
                try {
                    const response = await fetchWithTimeout(
                        `${YAHOO_QUOTE}/${symbol}?interval=1d&range=5y&events=div`,
                        { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }
                    );
                    const data = await response.json();
                    const result = data.chart?.result?.[0];
                    if (result) quoteResults[symbol] = result;
                } catch (e) {
                    errors.push(`${symbol}: ${e.message}`);
                }
            }));
        }

        // Fetch sector data for symbols that don't have one yet (equity only, not crypto)
        const sectorResults = {};
        const YAHOO_SUMMARY = 'https://query2.finance.yahoo.com/v10/finance/quoteSummary';
        const symbolsNeedingSector = uniqueSymbols.filter(s => !s.includes('-'));
        for (let i = 0; i < symbolsNeedingSector.length; i += batchSize) {
            const batch = symbolsNeedingSector.slice(i, i + batchSize);
            await Promise.all(batch.map(async (symbol) => {
                try {
                    const response = await fetchWithTimeout(
                        `${YAHOO_SUMMARY}/${encodeURIComponent(symbol)}?modules=assetProfile`,
                        { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }
                    );
                    const data = await response.json();
                    const sector = data.quoteSummary?.result?.[0]?.assetProfile?.sector;
                    if (sector) sectorResults[symbol] = sector;
                } catch (e) {
                    // sector fetch failure is non-fatal
                }
            }));
        }

        // Get existing dividends to avoid duplicates
        const existingDividendsResult = await pool.query(`
            SELECT symbol, date, price, portfolio_id
            FROM transactions
            WHERE type = 'dividend' ${portfolioFilter}
        `, params);

        const existingDivSet = new Set(
            existingDividendsResult.rows.map(d => `${d.portfolio_id}|${d.symbol}|${d.date}`)
        );

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // 1) Update prices for active holdings
            for (const holding of holdingRows) {
                const result = quoteResults[holding.symbol];
                if (!result) continue;

                const meta = result.meta;
                const currentPrice = meta.regularMarketPrice || meta.previousClose;
                const divEvents = result.events?.dividends || {};
                const oneYearAgo = Date.now() - 365 * 24 * 60 * 60 * 1000;
                let annualDividend = 0;

                for (const d of Object.values(divEvents)) {
                    if (d.date * 1000 >= oneYearAgo) annualDividend += d.amount;
                }

                const dividendYield = currentPrice > 0 ? Math.round((annualDividend / currentPrice) * 10000) / 100 : 0;
                const currency = meta.currency || 'USD';

                // Use second-to-last close from daily timeseries = yesterday's confirmed close.
                // Last close is today's partial/intraday bar (= currentPrice → dailyChange 0).
                // meta.previousClose as fallback; meta.chartPreviousClose is start-of-range price (wrong).
                const closesArr = result.indicators?.quote?.[0]?.close || [];
                const validCloses = closesArr.filter(c => c != null);
                const prevCloseFromSeries = validCloses.length >= 2 ? validCloses[validCloses.length - 2] : null;
                const prevClose = prevCloseFromSeries || meta.previousClose || currentPrice;


                const sector = sectorResults[holding.symbol] || null;
                const quoteTypeMap = { 'EQUITY': 'Stocks', 'ETF': 'ETFs', 'MUTUALFUND': 'Funds', 'CRYPTOCURRENCY': 'Crypto', 'INDEX': 'Indices' };
                const assetClass = quoteTypeMap[meta.quoteType] || null;
                await client.query(
                    `UPDATE transactions
                     SET current_price = $1, prev_close_price = $2, dividend_yield = $3, currency = $4,
                         sector = COALESCE($5, sector),
                         asset_class = COALESCE($8, asset_class)
                     WHERE portfolio_id = $6 AND symbol = $7 AND type IN ('buy', 'sell')`,
                    [currentPrice, prevClose, dividendYield, currency, sector, holding.portfolio_id, holding.symbol, assetClass]
                );
                pricesUpdated++;
            }

            // 2) Auto-add missing dividends + update currency for all symbols
            for (const holding of allSymbolRows) {
                const result = quoteResults[holding.symbol];
                if (!result) continue;

                const meta = result.meta;
                const currentPrice = meta.regularMarketPrice || meta.previousClose;
                const symbolCurrency = meta.currency || 'USD';
                const divEvents = result.events?.dividends || {};

                await client.query(
                    `UPDATE transactions SET currency = $1 WHERE portfolio_id = $2 AND symbol = $3`,
                    [symbolCurrency, holding.portfolio_id, holding.symbol]
                );

                const firstBuyDate = holding.first_buy_date;
                const isClosed = (holding.total_bought - holding.total_sold) <= 0.0001;

                const shareHistoryResult = await client.query(
                    `SELECT date, type, shares FROM transactions
                     WHERE portfolio_id = $1 AND symbol = $2 AND type IN ('buy', 'sell')
                     ORDER BY date ASC`,
                    [holding.portfolio_id, holding.symbol]
                );
                const shareHistory = shareHistoryResult.rows;

                for (const d of Object.values(divEvents)) {
                    const divDate = new Date(d.date * 1000).toISOString().split('T')[0];
                    if (divDate < firstBuyDate) continue;
                    if (isClosed && divDate > holding.last_trade_date) continue;

                    const key = `${holding.portfolio_id}|${holding.symbol}|${divDate}`;
                    if (existingDivSet.has(key)) continue;

                    let sharesAtDate = 0;
                    for (const tx of shareHistory) {
                        if (tx.date > divDate) break;
                        if (tx.type === 'buy') sharesAtDate += parseFloat(tx.shares);
                        else if (tx.type === 'sell') sharesAtDate -= parseFloat(tx.shares);
                    }

                    if (sharesAtDate <= 0) continue;

                    const divAmount = Math.round(sharesAtDate * d.amount * 100) / 100;
                    if (divAmount <= 0) continue;

                    await client.query(
                        `INSERT INTO transactions (portfolio_id, type, symbol, name, shares, price, current_price, dividend_yield, commission, currency, date)
                         VALUES ($1, 'dividend', $2, $3, NULL, $4, $5, 0, 0, $6, $7)`,
                        [holding.portfolio_id, holding.symbol, holding.name, divAmount, currentPrice, symbolCurrency, divDate]
                    );
                    existingDivSet.add(key);
                    dividendsAdded++;
                }
            }

            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }

        // Save snapshot after update
        const today = new Date().toISOString().split('T')[0];
        const saveSnapshot = async (pid) => {
            const s = await computePortfolioStats(pid);
            await pool.query(`DELETE FROM portfolio_snapshots WHERE portfolio_id = $1 AND date = $2`, [pid, today]);
            await pool.query(
                `INSERT INTO portfolio_snapshots (portfolio_id, total_value, total_invested, total_dividends, date) VALUES ($1, $2, $3, $4, $5)`,
                [pid, s.totalValue, s.totalInvested, s.totalDividendsReceived, today]
            );
        };

        if (!isAll) {
            await saveSnapshot(parseInt(portfolioId));
        } else {
            const allPortfolios = (await pool.query('SELECT id FROM portfolios')).rows;
            for (const p of allPortfolios) {
                await saveSnapshot(p.id);
            }
        }

        res.json({
            pricesUpdated,
            dividendsAdded,
            symbols: uniqueSymbols.length,
            errors: errors.length > 0 ? errors : undefined,
            message: `Updated ${pricesUpdated} prices, added ${dividendsAdded} dividends`
        });
    } catch (error) {
        console.error('Auto-update error:', error);
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;
