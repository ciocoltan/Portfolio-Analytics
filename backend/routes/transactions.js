const express = require('express');
const router = express.Router();
const { pool } = require('../database');
const { authenticate, checkPortfolioAccess } = require('../middleware/auth');

const isDev = process.env.NODE_ENV !== 'production';

// Validation helpers
function isValidDate(str) {
    return /^\d{4}-\d{2}-\d{2}$/.test(str) && !isNaN(Date.parse(str));
}

function isValidSymbol(str) {
    return typeof str === 'string' && str.length >= 1 && str.length <= 20 && /^[A-Za-z0-9.\-]+$/.test(str);
}

function sanitizeError(err) {
    console.error('Transaction error:', err.message);
    return isDev ? err.message : 'An error occurred processing your request';
}

// Get all transactions for a portfolio
router.get('/portfolio/:portfolioId', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.portfolioId);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });

        if (!await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const { type } = req.query;
        let query = 'SELECT * FROM transactions WHERE portfolio_id = $1';
        const params = [portfolioId];

        if (type && type !== 'all') {
            if (!['buy', 'sell', 'dividend'].includes(type)) {
                return res.status(400).json({ error: 'Invalid transaction type filter' });
            }
            query += ' AND type = $2';
            params.push(type);
        }

        query += ' ORDER BY date DESC, created_at DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

// Get single transaction
router.get('/:id', authenticate, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid transaction ID' });

        const result = await pool.query('SELECT * FROM transactions WHERE id = $1', [id]);
        if (!result.rows[0]) return res.status(404).json({ error: 'Transaction not found' });

        if (!await checkPortfolioAccess(req.user, result.rows[0].portfolio_id)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

// Create transaction
router.post('/', authenticate, async (req, res) => {
    try {
        const { portfolio_id, type, symbol, name, shares, price, current_price, dividend_yield, commission, currency, date } = req.body;

        // Required field validation
        if (!portfolio_id || !type || !symbol || !name || !price || !date) {
            return res.status(400).json({ error: 'Missing required fields: portfolio_id, type, symbol, name, price, date' });
        }

        if (!['buy', 'sell', 'dividend'].includes(type)) {
            return res.status(400).json({ error: 'Invalid transaction type. Must be: buy, sell, or dividend' });
        }

        if (!isValidSymbol(symbol)) {
            return res.status(400).json({ error: 'Invalid symbol format' });
        }

        if (!isValidDate(date)) {
            return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD' });
        }

        if (typeof price !== 'number' || price < 0) {
            return res.status(400).json({ error: 'Price must be a positive number' });
        }

        if (typeof name !== 'string' || name.length > 200) {
            return res.status(400).json({ error: 'Name must be a string under 200 characters' });
        }

        if ((type === 'buy' || type === 'sell') && (!shares || shares <= 0)) {
            return res.status(400).json({ error: 'Shares required and must be positive for buy/sell' });
        }

        if (!await checkPortfolioAccess(req.user, portfolio_id)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        // For sell transactions, check available shares
        if (type === 'sell') {
            const holdingResult = await pool.query(`
                SELECT
                    COALESCE(SUM(CASE WHEN type = 'buy' THEN shares ELSE 0 END), 0) -
                    COALESCE(SUM(CASE WHEN type = 'sell' THEN shares ELSE 0 END), 0) as available
                FROM transactions
                WHERE portfolio_id = $1 AND symbol = $2 AND type IN ('buy', 'sell')
            `, [portfolio_id, symbol.toUpperCase()]);

            const available = parseFloat(holdingResult.rows[0]?.available) || 0;
            if (available < shares) {
                return res.status(400).json({
                    error: `Insufficient shares. Available: ${available.toFixed(4)}`
                });
            }
        }

        const insertResult = await pool.query(`
            INSERT INTO transactions (portfolio_id, type, symbol, name, shares, price, current_price, dividend_yield, commission, currency, date)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *
        `, [
            parseInt(portfolio_id),
            type,
            symbol.toUpperCase().trim(),
            name.trim(),
            shares || null,
            parseFloat(price),
            parseFloat(current_price) || parseFloat(price),
            parseFloat(dividend_yield) || 0,
            parseFloat(commission) || 0,
            (currency || 'USD').toUpperCase().trim(),
            date
        ]);

        res.status(201).json(insertResult.rows[0]);
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

// Update transaction
router.put('/:id', authenticate, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid transaction ID' });

        const { type, symbol, name, shares, price, current_price, dividend_yield, commission, currency, date, portfolio_id } = req.body;

        // Verify the user owns the transaction's current portfolio
        const existing = await pool.query('SELECT portfolio_id FROM transactions WHERE id = $1', [id]);
        if (!existing.rows[0]) return res.status(404).json({ error: 'Transaction not found' });
        if (!await checkPortfolioAccess(req.user, existing.rows[0].portfolio_id)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        // If reassigning to a different portfolio, verify ownership of target too
        if (portfolio_id && parseInt(portfolio_id) !== existing.rows[0].portfolio_id) {
            if (!await checkPortfolioAccess(req.user, portfolio_id)) {
                return res.status(403).json({ error: 'Access denied' });
            }
        }

        // Validate provided fields
        if (type && !['buy', 'sell', 'dividend'].includes(type)) {
            return res.status(400).json({ error: 'Invalid transaction type' });
        }
        if (symbol && !isValidSymbol(symbol)) {
            return res.status(400).json({ error: 'Invalid symbol format' });
        }
        if (date && !isValidDate(date)) {
            return res.status(400).json({ error: 'Invalid date format' });
        }

        await pool.query(`
            UPDATE transactions
            SET type = COALESCE($1, type),
                symbol = COALESCE($2, symbol),
                name = COALESCE($3, name),
                shares = COALESCE($4, shares),
                price = COALESCE($5, price),
                current_price = COALESCE($6, current_price),
                dividend_yield = COALESCE($7, dividend_yield),
                commission = COALESCE($8, commission),
                currency = COALESCE($9, currency),
                date = COALESCE($10, date),
                portfolio_id = COALESCE($11, portfolio_id)
            WHERE id = $12
        `, [
            type,
            symbol?.toUpperCase()?.trim(),
            name?.trim(),
            shares != null ? parseFloat(shares) : null,
            price != null ? parseFloat(price) : null,
            current_price != null ? parseFloat(current_price) : null,
            dividend_yield != null ? parseFloat(dividend_yield) : null,
            commission != null ? parseFloat(commission) : null,
            currency?.toUpperCase()?.trim(),
            date,
            portfolio_id ? parseInt(portfolio_id) : null,
            id
        ]);

        const result = await pool.query('SELECT * FROM transactions WHERE id = $1', [id]);
        if (!result.rows[0]) return res.status(404).json({ error: 'Transaction not found' });
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

// Update current price for a symbol
router.put('/price/:portfolioId/:symbol', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.portfolioId);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });
        if (!isValidSymbol(req.params.symbol)) return res.status(400).json({ error: 'Invalid symbol' });

        if (!await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const { current_price, dividend_yield } = req.body;

        await pool.query(`
            UPDATE transactions
            SET current_price = COALESCE($1, current_price),
                dividend_yield = COALESCE($2, dividend_yield)
            WHERE portfolio_id = $3 AND symbol = $4
        `, [
            current_price != null ? parseFloat(current_price) : null,
            dividend_yield != null ? parseFloat(dividend_yield) : null,
            portfolioId,
            req.params.symbol.toUpperCase()
        ]);

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

// Delete transaction
router.delete('/:id', authenticate, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) return res.status(400).json({ error: 'Invalid transaction ID' });

        const existing = await pool.query('SELECT portfolio_id FROM transactions WHERE id = $1', [id]);
        if (!existing.rows[0]) return res.status(404).json({ error: 'Transaction not found' });
        if (!await checkPortfolioAccess(req.user, existing.rows[0].portfolio_id)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const result = await pool.query('DELETE FROM transactions WHERE id = $1 RETURNING id', [id]);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found' });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

// Get dividend history
router.get('/dividends/:portfolioId', authenticate, async (req, res) => {
    try {
        const portfolioId = parseInt(req.params.portfolioId);
        if (isNaN(portfolioId)) return res.status(400).json({ error: 'Invalid portfolio ID' });

        if (!await checkPortfolioAccess(req.user, portfolioId)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const result = await pool.query(`
            SELECT
                LEFT(date, 7) as month,
                SUM(price) as total
            FROM transactions
            WHERE portfolio_id = $1 AND type = 'dividend'
            GROUP BY LEFT(date, 7)
            ORDER BY month
        `, [portfolioId]);

        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: sanitizeError(error) });
    }
});

module.exports = router;
