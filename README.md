# Portfolio Analytics (first version)

A self-hosted investment portfolio tracker: portfolios, buy, sell and
dividend transactions, live prices, dividend income by month and year,
performance and allocation charts, several currencies, user roles and
two-factor sign-in.

This is the **first version** of Portfolio Analytics, written in early 2026
and published under the GNU AGPL v3. The app at
**[www.portanalytic.com](https://www.portanalytic.com)** is its newer
version: a separate codebase, hosted, and free forever. Use that one if you
just want to track your portfolio; use this one if you want to run your own
copy and read or change the code.

![The dashboard with the demo portfolio](docs/screenshot.jpg)

## Features

- **Portfolios** - create and manage several investment portfolios
- **Transactions** - buy, sell and dividend transactions
- **Prices** - live quotes through Yahoo Finance
- **Dividends** - income by month and by year
- **Charts** - portfolio value over time, allocation, gains and losses (Chart.js)
- **Currencies** - USD, EUR, GBP, ILS and more
- **Roles**
  - **Super admin** - every user's portfolios
  - **Admin** - the portfolios of the users they created
  - **User** - only their own portfolios
- **Security** - bcrypt passwords, JWT sessions, optional two-factor sign-in (TOTP), rate limits, Helmet headers

## Tech stack

| Layer | Technology |
|-------|-----------|
| Frontend | Vanilla JS, HTML, CSS |
| Backend | Node.js, Express |
| Database | PostgreSQL (any; Neon works too) |
| Auth | JWT, bcrypt, TOTP |
| Charts | Chart.js |

## Run it with Docker

```bash
git clone https://github.com/ciocoltan/Portfolio-Analytics.git
cd Portfolio-Analytics
cp .env.example .env
# In .env set POSTGRES_PASSWORD, JWT_SECRET and DEFAULT_ADMIN_PASSWORD
docker compose up -d
```

Open http://localhost:3001 and sign in with `DEFAULT_ADMIN_EMAIL` and
`DEFAULT_ADMIN_PASSWORD`. The first start creates that super admin and a
demo portfolio. Change the password after signing in.

## Run it with Node.js

You need Node.js 18 or later and a PostgreSQL database.

```bash
git clone https://github.com/ciocoltan/Portfolio-Analytics.git
cd Portfolio-Analytics
npm install
cd backend && npm install && cd ..
cp .env.example .env
# In .env set DATABASE_URL, JWT_SECRET and DEFAULT_ADMIN_PASSWORD
npm run dev
```

The app is on http://localhost:3001 (the `PORT` in `.env`).

### Environment variables

| Variable | Description |
|----------|-------------|
| `NODE_ENV` | `development` or `production` |
| `PORT` | Server port (3001 in `.env.example`) |
| `DATABASE_URL` | PostgreSQL connection string |
| `APP_URL` | The address people open the app at (reset links; allowed origin in production) |
| `JWT_SECRET` | A long random string, e.g. `openssl rand -hex 32` |
| `DEFAULT_ADMIN_EMAIL` | The first super admin, created on the first start |
| `DEFAULT_ADMIN_PASSWORD` | Their first password, 12 characters or more |
| `SMTP_*` | Optional, for password-reset emails |
| `POSTGRES_PASSWORD` | Docker only: the bundled database's password |

A self-hosted copy is a private tracker, so `index.html` and `robots.txt`
keep it out of search engines.

## Project Structure

```
portfolio-analytics/
├── index.html              # Main SPA page
├── app.js                  # Frontend application logic
├── styles.css              # Styles
├── config.js               # API endpoint auto-detection
├── backend/
│   ├── server.js           # Express server + middleware
│   ├── database.js         # DB init, migrations, seeding
│   ├── middleware/
│   │   └── auth.js         # JWT auth + role-based access
│   └── routes/
│       ├── auth.js         # Login, register, user management
│       ├── portfolios.js   # Portfolio CRUD + stats
│       ├── transactions.js # Transaction CRUD
│       └── stock-api.js    # Yahoo Finance proxy
├── scripts/
│   └── build.js            # Production build script
├── Dockerfile
├── docker-compose.yml
├── package.json
└── .env.example
```

## Build for a server

```bash
npm run build
cd dist
npm install --omit=dev
# Put a .env next to it (see .env.example), then:
npm start
```

## API Endpoints

All API routes require JWT authentication (except login).

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/auth/login` | Login |
| GET | `/api/auth/me` | Current user info |
| POST | `/api/auth/register` | Create user (admin+) |
| GET | `/api/auth/users` | List users (admin+) |
| GET | `/api/portfolios` | List portfolios |
| POST | `/api/portfolios` | Create portfolio |
| GET | `/api/portfolios/:id` | Portfolio details |
| GET | `/api/portfolios/all/stats` | Aggregated stats |
| GET | `/api/portfolios/all/holdings` | All holdings |
| POST | `/api/transactions` | Add transaction |
| GET | `/api/stocks/quote/:symbol` | Stock quote |
| GET | `/api/stocks/search?q=` | Stock search |

## Contributing

This repository does not take pull requests. Issues are welcome: bug
reports, questions and ideas. See [CONTRIBUTING.md](CONTRIBUTING.md), and
[SECURITY.md](SECURITY.md) for security reports.

## License

Copyright (C) 2026 Petru Ceciltan

This program is free software: you can redistribute it and/or modify it
under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, version 3. It is distributed WITHOUT ANY
WARRANTY. See [LICENSE](LICENSE) for the full text. If you run a modified
copy for other people over a network, the AGPL asks you to offer them its
source code.

Portfolio Analytics does not give investment advice. Prices come from third
parties and can be late or wrong.

## Name and logo

The license covers the code, not the name "Portfolio Analytics" or its
logo. If you publish a modified copy, please give it a name of its own and
do not present it as the official app or as www.portanalytic.com.
