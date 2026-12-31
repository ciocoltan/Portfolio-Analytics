const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { pool } = require('../database');
const { JWT_SECRET, authenticate, authorize, getAllowedUserIds } = require('../middleware/auth');
const OTPAuth = require('otpauth');
const QRCode = require('qrcode');

function validatePassword(password) {
    if (typeof password !== 'string') return 'Password must be a string';
    if (password.length < 12) return 'Password must be at least 12 characters';
    if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter';
    if (!/[a-z]/.test(password)) return 'Password must contain at least one lowercase letter';
    if (!/[0-9]/.test(password)) return 'Password must contain at least one number';
    if (!/[^A-Za-z0-9]/.test(password)) return 'Password must contain at least one special character';
    return null;
}

// SMTP transporter (lazy-initialized)
let mailTransporter = null;
function getMailTransporter() {
    if (!mailTransporter && process.env.SMTP_HOST && process.env.SMTP_USER) {
        mailTransporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT) || 587,
            secure: parseInt(process.env.SMTP_PORT) === 465,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });
    }
    return mailTransporter;
}

// Login
router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password are required' });
        }

        const result = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
        const user = result.rows[0];

        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        if (!user.is_active) {
            return res.status(403).json({ error: 'Account is deactivated' });
        }

        // Check if 2FA is enabled
        if (user.totp_enabled) {
            const tempToken = jwt.sign(
                { id: user.id, pre2fa: true },
                JWT_SECRET,
                { expiresIn: '5m' }
            );
            return res.json({ requires_2fa: true, temp_token: tempToken });
        }

        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        res.json({
            token,
            user: { id: user.id, email: user.email, display_name: user.display_name, role: user.role }
        });
    } catch (error) {
        console.error('Login error:', error.message);
        res.status(500).json({ error: 'Login failed' });
    }
});

// Public self-registration (creates a "user" role account)
router.post('/signup', async (req, res) => {
    try {
        const { email, password, display_name } = req.body;

        if (!email || !password || !display_name) {
            return res.status(400).json({ error: 'Email, password, and display name are required' });
        }

        const pwError = validatePassword(password);
        if (pwError) return res.status(400).json({ error: pwError });

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ error: 'Invalid email format' });
        }

        if (display_name.trim().length < 2) {
            return res.status(400).json({ error: 'Display name must be at least 2 characters' });
        }

        const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase().trim()]);
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'Email already registered' });
        }

        const password_hash = await bcrypt.hash(password, 10);
        const result = await pool.query(
            `INSERT INTO users (email, password_hash, display_name, role)
             VALUES ($1, $2, $3, 'user') RETURNING id, email, display_name, role, created_at`,
            [email.toLowerCase().trim(), password_hash, display_name.trim()]
        );

        // Auto-login after registration
        const user = result.rows[0];
        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        res.status(201).json({ token, user });
    } catch (error) {
        console.error('Signup error:', error.message);
        res.status(500).json({ error: 'Registration failed' });
    }
});

// Request password reset — sends an email with a reset link
router.post('/forgot-password', async (req, res) => {
    try {
        const { email } = req.body;

        if (!email) {
            return res.status(400).json({ error: 'Email is required' });
        }

        // Always return success to avoid revealing if email exists
        const successMsg = 'If an account with that email exists, a password reset link has been sent.';

        const result = await pool.query('SELECT id, is_active FROM users WHERE email = $1', [email.toLowerCase().trim()]);
        if (!result.rows[0] || !result.rows[0].is_active) {
            return res.json({ success: true, message: successMsg });
        }

        const userId = result.rows[0].id;

        // Invalidate any existing tokens for this user
        await pool.query('UPDATE password_reset_tokens SET used = TRUE WHERE user_id = $1 AND used = FALSE', [userId]);

        // Generate a secure token (48 bytes = 64 chars in hex)
        const token = crypto.randomBytes(48).toString('hex');
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

        await pool.query(
            'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
            [userId, token, expiresAt]
        );

        // Build the reset link
        const appUrl = (process.env.APP_URL || 'http://localhost:3001').replace(/\/$/, '');
        const resetLink = `${appUrl}/?reset_token=${token}`;

        // Send the email
        const transport = getMailTransporter();
        if (transport) {
            const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;
            await transport.sendMail({
                from: fromAddress,
                to: email.toLowerCase().trim(),
                subject: 'Password Reset — Portfolio Analytics',
                html: `
                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 0;">
                        <h2 style="color: #1e1b4b; margin-bottom: 16px;">Password Reset</h2>
                        <p style="color: #475569; line-height: 1.6;">You requested a password reset for your Portfolio Analytics account.</p>
                        <p style="color: #475569; line-height: 1.6;">Click the button below to set a new password. This link expires in <strong>1 hour</strong>.</p>
                        <div style="text-align: center; margin: 32px 0;">
                            <a href="${resetLink}" style="display: inline-block; background: linear-gradient(135deg, #6366f1, #a855f7); color: #fff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-weight: 600; font-size: 15px;">Reset Password</a>
                        </div>
                        <p style="color: #94a3b8; font-size: 13px; line-height: 1.5;">If you didn't request this, you can safely ignore this email. Your password will not be changed.</p>
                        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
                        <p style="color: #94a3b8; font-size: 12px;">Portfolio Analytics</p>
                    </div>
                `
            });
            console.log(`Password reset email sent to ${email}`);
        } else {
            console.warn('SMTP not configured — reset token generated but email not sent. Token:', token);
        }

        res.json({ success: true, message: successMsg });
    } catch (error) {
        console.error('Forgot password error:', error.message);
        res.status(500).json({ error: 'Password reset failed' });
    }
});

// Validate a reset token (check if it's still valid)
router.get('/reset-password/:token', async (req, res) => {
    try {
        const { token } = req.params;
        const result = await pool.query(
            'SELECT id, expires_at, used FROM password_reset_tokens WHERE token = $1',
            [token]
        );

        if (!result.rows[0]) {
            return res.status(400).json({ valid: false, error: 'Invalid reset link' });
        }

        const row = result.rows[0];
        if (row.used) {
            return res.status(400).json({ valid: false, error: 'This reset link has already been used' });
        }
        if (new Date(row.expires_at) < new Date()) {
            return res.status(400).json({ valid: false, error: 'This reset link has expired' });
        }

        res.json({ valid: true });
    } catch (error) {
        console.error('Validate reset token error:', error.message);
        res.status(500).json({ valid: false, error: 'Validation failed' });
    }
});

// Reset password using token
router.post('/reset-password', async (req, res) => {
    try {
        const { token, new_password } = req.body;

        if (!token || !new_password) {
            return res.status(400).json({ error: 'Token and new password are required' });
        }

        const pwError = validatePassword(new_password);
        if (pwError) return res.status(400).json({ error: pwError });

        const result = await pool.query(
            `SELECT prt.id, prt.user_id, prt.expires_at, prt.used, u.is_active
             FROM password_reset_tokens prt
             JOIN users u ON u.id = prt.user_id
             WHERE prt.token = $1`,
            [token]
        );

        if (!result.rows[0]) {
            return res.status(400).json({ error: 'Invalid reset link' });
        }

        const row = result.rows[0];
        if (row.used) {
            return res.status(400).json({ error: 'This reset link has already been used' });
        }
        if (new Date(row.expires_at) < new Date()) {
            return res.status(400).json({ error: 'This reset link has expired. Please request a new one.' });
        }
        if (!row.is_active) {
            return res.status(403).json({ error: 'Account is deactivated' });
        }

        // Update password
        const hash = await bcrypt.hash(new_password, 10);
        await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, row.user_id]);

        // Mark token as used
        await pool.query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [row.id]);

        res.json({ success: true, message: 'Password has been reset successfully. You can now sign in.' });
    } catch (error) {
        console.error('Reset password error:', error.message);
        res.status(500).json({ error: 'Password reset failed' });
    }
});

// Get current user
router.get('/me', authenticate, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT id, email, display_name, role, totp_enabled, created_at FROM users WHERE id = $1',
            [req.user.id]
        );
        if (!result.rows[0]) return res.status(404).json({ error: 'User not found' });
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Get user error:', error.message);
        res.status(500).json({ error: 'Failed to get user info' });
    }
});

// Register new user (admin+ only)
router.post('/register', authenticate, authorize('super_admin', 'admin'), async (req, res) => {
    try {
        const { email, password, display_name, role } = req.body;

        if (!email || !password || !display_name) {
            return res.status(400).json({ error: 'Email, password, and display name are required' });
        }

        const pwError = validatePassword(password);
        if (pwError) return res.status(400).json({ error: pwError });

        const allowedRole = role || 'user';
        if (!['super_admin', 'admin', 'user'].includes(allowedRole)) {
            return res.status(400).json({ error: 'Invalid role' });
        }

        // Admins can only create users, super_admins can create any role
        if (req.user.role === 'admin' && allowedRole !== 'user') {
            return res.status(403).json({ error: 'Admins can only create users with role "user"' });
        }

        const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase().trim()]);
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'Email already registered' });
        }

        const password_hash = await bcrypt.hash(password, 10);
        const result = await pool.query(
            `INSERT INTO users (email, password_hash, display_name, role, created_by)
             VALUES ($1, $2, $3, $4, $5) RETURNING id, email, display_name, role, created_at`,
            [email.toLowerCase().trim(), password_hash, display_name.trim(), allowedRole, req.user.id]
        );

        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Register error:', error.message);
        res.status(500).json({ error: 'Registration failed' });
    }
});

// Change password
router.put('/change-password', authenticate, async (req, res) => {
    try {
        const { current_password, new_password } = req.body;
        if (!current_password || !new_password) {
            return res.status(400).json({ error: 'Current and new password are required' });
        }
        const pwError = validatePassword(new_password);
        if (pwError) return res.status(400).json({ error: pwError });


        const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
        if (!result.rows[0]) return res.status(404).json({ error: 'User not found' });

        const valid = await bcrypt.compare(current_password, result.rows[0].password_hash);
        if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });

        const hash = await bcrypt.hash(new_password, 10);
        await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.user.id]);

        res.json({ success: true });
    } catch (error) {
        console.error('Change password error:', error.message);
        res.status(500).json({ error: 'Failed to change password' });
    }
});

// List users (admin+ only)
router.get('/users', authenticate, authorize('super_admin', 'admin'), async (req, res) => {
    try {
        let query, params;
        if (req.user.role === 'super_admin') {
            query = 'SELECT id, email, display_name, role, is_active, created_by, created_at FROM users ORDER BY created_at';
            params = [];
        } else {
            // Admin sees themselves + users they created
            query = 'SELECT id, email, display_name, role, is_active, created_by, created_at FROM users WHERE id = $1 OR created_by = $1 ORDER BY created_at';
            params = [req.user.id];
        }
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (error) {
        console.error('List users error:', error.message);
        res.status(500).json({ error: 'Failed to list users' });
    }
});

// Update user (admin+ only)
router.put('/users/:id', authenticate, authorize('super_admin', 'admin'), async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        if (isNaN(userId)) return res.status(400).json({ error: 'Invalid user ID' });

        // Check permission
        if (req.user.role === 'admin') {
            const check = await pool.query('SELECT created_by FROM users WHERE id = $1', [userId]);
            if (!check.rows[0] || (check.rows[0].created_by !== req.user.id && userId !== req.user.id)) {
                return res.status(403).json({ error: 'You can only manage users you created' });
            }
        }

        const { display_name, role, is_active } = req.body;

        if (role && !['super_admin', 'admin', 'user'].includes(role)) {
            return res.status(400).json({ error: 'Invalid role' });
        }
        if (req.user.role === 'admin' && role && role !== 'user') {
            return res.status(403).json({ error: 'Admins can only assign role "user"' });
        }

        await pool.query(
            `UPDATE users SET
                display_name = COALESCE($1, display_name),
                role = COALESCE($2, role),
                is_active = COALESCE($3, is_active)
             WHERE id = $4`,
            [display_name?.trim(), role, is_active, userId]
        );

        const result = await pool.query(
            'SELECT id, email, display_name, role, is_active, created_at FROM users WHERE id = $1',
            [userId]
        );
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update user error:', error.message);
        res.status(500).json({ error: 'Failed to update user' });
    }
});

// Delete/deactivate user (admin+ only)
router.delete('/users/:id', authenticate, authorize('super_admin', 'admin'), async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        if (isNaN(userId)) return res.status(400).json({ error: 'Invalid user ID' });

        if (userId === req.user.id) {
            return res.status(400).json({ error: 'Cannot delete yourself' });
        }

        if (req.user.role === 'admin') {
            const check = await pool.query('SELECT created_by FROM users WHERE id = $1', [userId]);
            if (!check.rows[0] || check.rows[0].created_by !== req.user.id) {
                return res.status(403).json({ error: 'You can only delete users you created' });
            }
        }

        await pool.query('UPDATE users SET is_active = false WHERE id = $1', [userId]);
        res.json({ success: true });
    } catch (error) {
        console.error('Delete user error:', error.message);
        res.status(500).json({ error: 'Failed to delete user' });
    }
});

// ── Two-Factor Authentication ────────────────────────────────────────────────

// Validate 2FA during login
router.post('/2fa/validate', async (req, res) => {
    try {
        const { temp_token, totp_code } = req.body;
        if (!temp_token || !totp_code) {
            return res.status(400).json({ error: 'Token and code are required' });
        }

        let payload;
        try {
            payload = jwt.verify(temp_token, JWT_SECRET);
        } catch {
            return res.status(401).json({ error: 'Invalid or expired verification session' });
        }

        if (!payload.pre2fa) {
            return res.status(400).json({ error: 'Invalid token type' });
        }

        const result = await pool.query(
            'SELECT id, email, display_name, role, totp_secret, totp_enabled FROM users WHERE id = $1',
            [payload.id]
        );
        const user = result.rows[0];
        if (!user || !user.totp_enabled || !user.totp_secret) {
            return res.status(400).json({ error: '2FA is not configured' });
        }

        const totp = new OTPAuth.TOTP({
            secret: OTPAuth.Secret.fromBase32(user.totp_secret),
            algorithm: 'SHA1',
            digits: 6,
            period: 30
        });

        const delta = totp.validate({ token: totp_code.toString().trim(), window: 1 });
        if (delta === null) {
            return res.status(401).json({ error: 'Invalid verification code' });
        }

        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        res.json({
            token,
            user: { id: user.id, email: user.email, display_name: user.display_name, role: user.role }
        });
    } catch (error) {
        console.error('2FA validate error:', error.message);
        res.status(500).json({ error: '2FA verification failed' });
    }
});

// Setup 2FA — generate secret and QR code
router.post('/2fa/setup', authenticate, async (req, res) => {
    try {
        const secret = new OTPAuth.Secret({ size: 20 });
        const totp = new OTPAuth.TOTP({
            issuer: 'Portfolio Analytics',
            label: req.user.email,
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
            secret
        });

        // Store secret (not yet enabled)
        await pool.query('UPDATE users SET totp_secret = $1 WHERE id = $2', [secret.base32, req.user.id]);

        const uri = totp.toString();
        const qrDataUrl = await QRCode.toDataURL(uri, { width: 256, margin: 2 });

        res.json({
            secret: secret.base32,
            qr: qrDataUrl,
            uri
        });
    } catch (error) {
        console.error('2FA setup error:', error.message);
        res.status(500).json({ error: '2FA setup failed' });
    }
});

// Verify setup — confirm code and enable 2FA
router.post('/2fa/verify-setup', authenticate, async (req, res) => {
    try {
        const { totp_code } = req.body;
        if (!totp_code) {
            return res.status(400).json({ error: 'Verification code is required' });
        }

        const result = await pool.query('SELECT totp_secret FROM users WHERE id = $1', [req.user.id]);
        if (!result.rows[0]?.totp_secret) {
            return res.status(400).json({ error: 'Please initiate 2FA setup first' });
        }

        const totp = new OTPAuth.TOTP({
            secret: OTPAuth.Secret.fromBase32(result.rows[0].totp_secret),
            algorithm: 'SHA1',
            digits: 6,
            period: 30
        });

        const delta = totp.validate({ token: totp_code.toString().trim(), window: 1 });
        if (delta === null) {
            return res.status(401).json({ error: 'Invalid code. Please try again.' });
        }

        await pool.query('UPDATE users SET totp_enabled = TRUE WHERE id = $1', [req.user.id]);
        res.json({ success: true, message: '2FA has been enabled successfully' });
    } catch (error) {
        console.error('2FA verify-setup error:', error.message);
        res.status(500).json({ error: '2FA verification failed' });
    }
});

// Disable 2FA
router.post('/2fa/disable', authenticate, async (req, res) => {
    try {
        const { totp_code } = req.body;
        if (!totp_code) {
            return res.status(400).json({ error: 'Verification code is required to disable 2FA' });
        }

        const result = await pool.query('SELECT totp_secret, totp_enabled FROM users WHERE id = $1', [req.user.id]);
        if (!result.rows[0]?.totp_enabled) {
            return res.status(400).json({ error: '2FA is not enabled' });
        }

        const totp = new OTPAuth.TOTP({
            secret: OTPAuth.Secret.fromBase32(result.rows[0].totp_secret),
            algorithm: 'SHA1',
            digits: 6,
            period: 30
        });

        const delta = totp.validate({ token: totp_code.toString().trim(), window: 1 });
        if (delta === null) {
            return res.status(401).json({ error: 'Invalid code' });
        }

        await pool.query('UPDATE users SET totp_enabled = FALSE, totp_secret = NULL WHERE id = $1', [req.user.id]);
        res.json({ success: true, message: '2FA has been disabled' });
    } catch (error) {
        console.error('2FA disable error:', error.message);
        res.status(500).json({ error: 'Failed to disable 2FA' });
    }
});

module.exports = router;
