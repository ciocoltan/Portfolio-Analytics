const jwt = require('jsonwebtoken');
const { pool } = require('../database');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    if (process.env.NODE_ENV === 'production') {
        console.error('FATAL: JWT_SECRET environment variable is not set in production.');
        process.exit(1);
    } else {
        console.warn('WARNING: JWT_SECRET is not set. Using insecure default for development only.');
    }
}
const _JWT_SECRET = JWT_SECRET || 'dev-secret-change-in-production';

function authenticate(req, res, next) {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    try {
        const token = header.split(' ')[1];
        const payload = jwt.verify(token, _JWT_SECRET);
        if (payload.pre2fa) {
            return res.status(401).json({ error: '2FA verification required' });
        }
        req.user = payload;
        next();
    } catch {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
}

function authorize(...roles) {
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ error: 'Authentication required' });
        if (!roles.includes(req.user.role)) {
            return res.status(403).json({ error: 'Insufficient permissions' });
        }
        next();
    };
}

async function getAllowedUserIds(user) {
    if (user.role === 'super_admin') return null; // null = no filter
    if (user.role === 'admin') {
        const result = await pool.query(
            'SELECT id FROM users WHERE id = $1 OR created_by = $1',
            [user.id]
        );
        return result.rows.map(r => r.id);
    }
    return [user.id];
}

async function checkPortfolioAccess(user, portfolioId) {
    const userIds = await getAllowedUserIds(user);
    if (userIds === null) return true; // super_admin
    const result = await pool.query('SELECT user_id FROM portfolios WHERE id = $1', [portfolioId]);
    if (!result.rows[0]) return false;
    return userIds.includes(result.rows[0].user_id);
}

function buildPortfolioFilter(userIds, paramOffset = 1) {
    if (userIds === null) return { clause: '', params: [] };
    const placeholders = userIds.map((_, i) => `$${paramOffset + i}`).join(',');
    return {
        clause: `AND user_id IN (${placeholders})`,
        params: userIds
    };
}

module.exports = {
    JWT_SECRET: _JWT_SECRET,
    authenticate,
    authorize,
    getAllowedUserIds,
    checkPortfolioAccess,
    buildPortfolioFilter
};
