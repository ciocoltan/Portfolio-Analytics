require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL environment variable is required.');
    console.error('Copy .env.example to .env and set your PostgreSQL connection string.');
    process.exit(1);
}

// Any PostgreSQL works through the standard driver (pg). A Neon database
// (a neon.tech address) goes through Neon's serverless driver instead, which
// talks over WebSockets on port 443, for networks that block port 5432.
let Pool;
if (process.env.DATABASE_URL.includes('neon.tech')) {
    const neon = require('@neondatabase/serverless');
    neon.neonConfig.webSocketConstructor = require('ws');
    Pool = neon.Pool;
} else {
    Pool = require('pg').Pool;
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 30000
});

pool.on('error', (err) => {
    console.error('Unexpected pool error:', err.message);
});

async function initDB() {
    const bcrypt = require('bcryptjs');
    const client = await pool.connect();
    try {
        // Users table (must be created before portfolios due to FK)
        await client.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('super_admin', 'admin', 'user')),
                created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
                is_active BOOLEAN DEFAULT TRUE,
                created_at TIMESTAMP DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
            CREATE INDEX IF NOT EXISTS idx_users_created_by ON users(created_by);
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS portfolios (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL,
                currency TEXT NOT NULL DEFAULT 'USD',
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                created_at TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS transactions (
                id SERIAL PRIMARY KEY,
                portfolio_id INTEGER NOT NULL,
                type TEXT NOT NULL CHECK(type IN ('buy', 'sell', 'dividend')),
                symbol TEXT NOT NULL,
                name TEXT NOT NULL,
                shares DOUBLE PRECISION,
                price DOUBLE PRECISION NOT NULL,
                current_price DOUBLE PRECISION DEFAULT 0,
                prev_close_price DOUBLE PRECISION DEFAULT 0,
                dividend_yield DOUBLE PRECISION DEFAULT 0,
                commission DOUBLE PRECISION DEFAULT 0,
                currency TEXT DEFAULT 'USD',
                date TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW(),
                CONSTRAINT fk_transactions_portfolio
                    FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS prices_history (
                id SERIAL PRIMARY KEY,
                symbol TEXT NOT NULL,
                price DOUBLE PRECISION NOT NULL,
                date TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(symbol, date)
            );

            CREATE TABLE IF NOT EXISTS portfolio_snapshots (
                id SERIAL PRIMARY KEY,
                portfolio_id INTEGER,
                total_value DOUBLE PRECISION NOT NULL,
                total_invested DOUBLE PRECISION NOT NULL,
                total_dividends DOUBLE PRECISION NOT NULL DEFAULT 0,
                date TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW(),
                CONSTRAINT fk_snapshots_portfolio
                    FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS cash_entries (
                id SERIAL PRIMARY KEY,
                portfolio_id INTEGER NOT NULL,
                date TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'deposit' CHECK(type IN ('deposit', 'withdrawal')),
                amount NUMERIC NOT NULL,
                note TEXT,
                created_at TIMESTAMP DEFAULT NOW(),
                CONSTRAINT fk_cash_entries_portfolio
                    FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS invested_entries (
                id SERIAL PRIMARY KEY,
                date TEXT NOT NULL,
                amount NUMERIC NOT NULL,
                note TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);

        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_transactions_portfolio ON transactions(portfolio_id);
            CREATE INDEX IF NOT EXISTS idx_transactions_symbol ON transactions(symbol);
            CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
            CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type);
            CREATE INDEX IF NOT EXISTS idx_prices_history_symbol ON prices_history(symbol);
            CREATE INDEX IF NOT EXISTS idx_prices_history_date ON prices_history(date);
            CREATE INDEX IF NOT EXISTS idx_portfolio_snapshots_portfolio ON portfolio_snapshots(portfolio_id);
            CREATE INDEX IF NOT EXISTS idx_portfolio_snapshots_date ON portfolio_snapshots(date);
            CREATE INDEX IF NOT EXISTS idx_cash_entries_portfolio ON cash_entries(portfolio_id);
            CREATE INDEX IF NOT EXISTS idx_cash_entries_date ON cash_entries(date);
            CREATE INDEX IF NOT EXISTS idx_invested_entries_date ON invested_entries(date);
        `);

        // Password reset tokens table
        await client.query(`
            CREATE TABLE IF NOT EXISTS password_reset_tokens (
                id SERIAL PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                token TEXT NOT NULL UNIQUE,
                expires_at TIMESTAMP NOT NULL,
                used BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_reset_tokens_token ON password_reset_tokens(token);
            CREATE INDEX IF NOT EXISTS idx_reset_tokens_user ON password_reset_tokens(user_id);
        `);

        // Migration: add prev_close_price if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'transactions' AND column_name = 'prev_close_price'
                ) THEN
                    ALTER TABLE transactions ADD COLUMN prev_close_price DOUBLE PRECISION DEFAULT 0;
                END IF;
            END $$;
        `);

        // Migration: add cash_balance to portfolios if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'portfolios' AND column_name = 'cash_balance'
                ) THEN
                    ALTER TABLE portfolios ADD COLUMN cash_balance NUMERIC DEFAULT 0;
                END IF;
            END $$;
        `);

        // Migration: add user_id to portfolios if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'portfolios' AND column_name = 'user_id'
                ) THEN
                    ALTER TABLE portfolios ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
                    CREATE INDEX IF NOT EXISTS idx_portfolios_user ON portfolios(user_id);
                END IF;
            END $$;
        `);

        // Migration: add portfolio_id to invested_entries if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'invested_entries' AND column_name = 'portfolio_id'
                ) THEN
                    ALTER TABLE invested_entries ADD COLUMN portfolio_id INTEGER REFERENCES portfolios(id) ON DELETE SET NULL;
                    CREATE INDEX IF NOT EXISTS idx_invested_entries_portfolio ON invested_entries(portfolio_id);
                END IF;
            END $$;
        `);

        // Migration: add 2FA columns if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'users' AND column_name = 'totp_secret'
                ) THEN
                    ALTER TABLE users ADD COLUMN totp_secret TEXT DEFAULT NULL;
                    ALTER TABLE users ADD COLUMN totp_enabled BOOLEAN DEFAULT FALSE;
                END IF;
            END $$;
        `);

        // Migration: add sector column to transactions if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'transactions' AND column_name = 'sector'
                ) THEN
                    ALTER TABLE transactions ADD COLUMN sector TEXT DEFAULT NULL;
                END IF;
            END $$;
        `);

        // Migration: add country and asset_class columns if missing
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'transactions' AND column_name = 'country'
                ) THEN
                    ALTER TABLE transactions ADD COLUMN country TEXT DEFAULT NULL;
                END IF;
            END $$;
        `);
        await client.query(`
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'transactions' AND column_name = 'asset_class'
                ) THEN
                    ALTER TABLE transactions ADD COLUMN asset_class TEXT DEFAULT NULL;
                END IF;
            END $$;
        `);

        // Seed super admin if no users exist
        const userCount = await client.query('SELECT COUNT(*) as count FROM users');
        if (parseInt(userCount.rows[0].count) === 0) {
            const adminEmail = (process.env.DEFAULT_ADMIN_EMAIL || 'admin@example.com').toLowerCase();
            const adminPassword = process.env.DEFAULT_ADMIN_PASSWORD;
            if (!adminPassword) {
                console.error('FATAL: DEFAULT_ADMIN_PASSWORD environment variable is not set. Cannot create super admin.');
                process.exit(1);
            }
            const hash = await bcrypt.hash(adminPassword, 10);
            const adminResult = await client.query(
                `INSERT INTO users (email, password_hash, display_name, role)
                 VALUES ($1, $2, $3, $4) RETURNING id`,
                [adminEmail, hash, 'Super Admin', 'super_admin']
            );
            const adminId = adminResult.rows[0].id;

            // Assign existing portfolios to the super admin
            await client.query('UPDATE portfolios SET user_id = $1 WHERE user_id IS NULL', [adminId]);
            console.log(`Super admin created: ${adminEmail}`);
        }

        // Insert demo portfolio if none exists
        const countResult = await client.query('SELECT COUNT(*) as count FROM portfolios');
        if (parseInt(countResult.rows[0].count) === 0) {
            const portfolioResult = await client.query(
                "INSERT INTO portfolios (name, currency) VALUES ($1, $2) RETURNING id",
                ['Demo Portfolio', 'USD']
            );
            const portfolioId = portfolioResult.rows[0].id;

            const demoTransactions = [
                [portfolioId, 'buy', 'AAPL', 'Apple Inc.', 50, 145.20, 178.50, 0.52, 4.95, '2024-03-15'],
                [portfolioId, 'buy', 'MSFT', 'Microsoft Corp.', 30, 280.50, 378.90, 0.74, 4.95, '2024-04-10'],
                [portfolioId, 'buy', 'JNJ', 'Johnson & Johnson', 25, 162.30, 158.40, 2.95, 4.95, '2024-05-20'],
                [portfolioId, 'buy', 'PG', 'Procter & Gamble', 40, 138.60, 152.80, 2.45, 4.95, '2024-06-01'],
                [portfolioId, 'buy', 'KO', 'Coca-Cola Co.', 60, 55.20, 62.30, 2.98, 4.95, '2024-06-15'],
                [portfolioId, 'buy', 'VZ', 'Verizon Communications', 45, 42.80, 38.50, 6.89, 4.95, '2024-07-01'],
                [portfolioId, 'buy', 'O', 'Realty Income Corp.', 35, 62.40, 58.20, 5.42, 4.95, '2024-07-20'],
                [portfolioId, 'buy', 'ABBV', 'AbbVie Inc.', 20, 142.50, 168.30, 3.68, 4.95, '2024-08-05'],
                [portfolioId, 'buy', 'PEP', 'PepsiCo Inc.', 28, 168.20, 172.40, 2.78, 4.95, '2024-08-15'],
                [portfolioId, 'buy', 'MCD', "McDonald's Corp.", 15, 265.80, 295.60, 2.15, 4.95, '2024-09-01'],
                [portfolioId, 'buy', 'NEE', 'NextEra Energy', 38, 72.40, 68.90, 2.72, 4.95, '2024-09-20'],
                [portfolioId, 'buy', 'BNS', 'Bank of Nova Scotia', 55, 52.30, 48.70, 6.24, 4.95, '2024-10-01'],
                [portfolioId, 'buy', 'AAPL', 'Apple Inc.', 20, 172.50, 178.50, 0.52, 4.95, '2024-11-10'],
                [portfolioId, 'dividend', 'AAPL', 'Apple Inc.', null, 12.50, 178.50, 0.52, 0, '2024-08-15'],
                [portfolioId, 'dividend', 'MSFT', 'Microsoft Corp.', null, 22.50, 378.90, 0.74, 0, '2024-09-12'],
                [portfolioId, 'dividend', 'KO', 'Coca-Cola Co.', null, 29.10, 62.30, 2.98, 0, '2024-10-01'],
                [portfolioId, 'dividend', 'PG', 'Procter & Gamble', null, 39.84, 152.80, 2.45, 0, '2024-10-15'],
                [portfolioId, 'dividend', 'O', 'Realty Income Corp.', null, 9.18, 58.20, 5.42, 0, '2024-10-31'],
                [portfolioId, 'dividend', 'ABBV', 'AbbVie Inc.', null, 31.00, 168.30, 3.68, 0, '2024-11-15'],
                [portfolioId, 'dividend', 'VZ', 'Verizon Communications', null, 29.93, 38.50, 6.89, 0, '2024-11-01'],
                [portfolioId, 'dividend', 'AAPL', 'Apple Inc.', null, 17.50, 178.50, 0.52, 0, '2024-11-15'],
                [portfolioId, 'dividend', 'JNJ', 'Johnson & Johnson', null, 30.00, 158.40, 2.95, 0, '2024-12-10'],
                [portfolioId, 'dividend', 'MSFT', 'Microsoft Corp.', null, 22.50, 378.90, 0.74, 0, '2024-12-12'],
                [portfolioId, 'dividend', 'KO', 'Coca-Cola Co.', null, 29.10, 62.30, 2.98, 0, '2025-01-02'],
                [portfolioId, 'dividend', 'PEP', 'PepsiCo Inc.', null, 37.24, 172.40, 2.78, 0, '2025-01-06'],
                [portfolioId, 'dividend', 'MCD', "McDonald's Corp.", null, 24.30, 295.60, 2.15, 0, '2025-01-15'],
                [portfolioId, 'dividend', 'BNS', 'Bank of Nova Scotia', null, 55.00, 48.70, 6.24, 0, '2025-01-28'],
                [portfolioId, 'dividend', 'NEE', 'NextEra Energy', null, 19.95, 68.90, 2.72, 0, '2025-02-03'],
                [portfolioId, 'dividend', 'O', 'Realty Income Corp.', null, 9.18, 58.20, 5.42, 0, '2025-01-31'],
                [portfolioId, 'dividend', 'AAPL', 'Apple Inc.', null, 17.50, 178.50, 0.52, 0, '2025-02-14'],
                [portfolioId, 'dividend', 'ABBV', 'AbbVie Inc.', null, 31.00, 168.30, 3.68, 0, '2025-02-15'],
            ];

            for (const tx of demoTransactions) {
                await client.query(
                    `INSERT INTO transactions (portfolio_id, type, symbol, name, shares, price, current_price, dividend_yield, commission, date)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                    tx
                );
            }

            // Generate demo portfolio snapshots
            const sortedTx = [...demoTransactions].sort((a, b) => a[9].localeCompare(b[9]));
            const startDate = new Date('2024-03-15');
            const today = new Date();
            let investedSoFar = 0;
            let dividendsSoFar = 0;
            let baseValue = 0;
            let txIndex = 0;
            const current = new Date(startDate);

            while (current <= today) {
                const dateStr = current.toISOString().split('T')[0];
                while (txIndex < sortedTx.length && sortedTx[txIndex][9] <= dateStr) {
                    const tx = sortedTx[txIndex];
                    if (tx[1] === 'buy') {
                        investedSoFar += tx[4] * tx[5] + (tx[8] || 0);
                        baseValue += tx[4] * tx[6];
                    } else if (tx[1] === 'dividend') {
                        dividendsSoFar += tx[5];
                    }
                    txIndex++;
                }
                if (investedSoFar > 0) {
                    const daysSinceStart = Math.floor((current - startDate) / (1000 * 60 * 60 * 24));
                    const trendFactor = 1 + (daysSinceStart / 365) * 0.12;
                    const noise = 1 + (Math.random() - 0.48) * 0.015;
                    baseValue = baseValue * noise;
                    const snapshotValue = Math.max(investedSoFar * 0.8, baseValue * trendFactor * noise);
                    await client.query(
                        `INSERT INTO portfolio_snapshots (portfolio_id, total_value, total_invested, total_dividends, date)
                         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
                        [portfolioId, snapshotValue, investedSoFar, dividendsSoFar, dateStr]
                    );
                }
                current.setDate(current.getDate() + 1);
            }

            console.log('Demo portfolio, transactions, and snapshots created');
        }
    } finally {
        client.release();
    }
}

module.exports = { pool, initDB };
