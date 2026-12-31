# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it
privately through GitHub: the repository's **Security** tab, then
**Report a vulnerability**.

Include what you found, how to reproduce it and what it affects. You will
get an answer, and credit if you want it once it is fixed.

## Scope

This is the first version of Portfolio Analytics, published as is. Fixes
are made on a best-effort basis. The hosted app at www.portanalytic.com is a
separate, newer codebase: a report about it is welcome through the same
channel.

## Running your own copy

- Set a long random `JWT_SECRET` and a strong `DEFAULT_ADMIN_PASSWORD`, and
  change the admin password after the first sign-in.
- Serve it over HTTPS behind a reverse proxy, with `NODE_ENV=production`
  and `APP_URL` set to its address.
- Never commit your `.env` file.
