# ACS System — Setup Guide

## Requirements

- Node.js
- VS Code
- Live Server extension
- Supabase credentials (.env file)

## How to run

1. Clone the repository or download the latest project files
2. Place the `.env` file in the project root
3. Add `ACS_REQUEST_LOG=1` to the `.env` file to enable API request logs
4. Run `install-all.bat` to install the dependencies
5. Run `start-all.bat` to start the backend
6. Open `frontend/index.html` using Live Server
7. Log in using your Customer, Staff, or Admin account

## Checking the API

Open `http://localhost:3000/health` to check the backend and database connection

Monitor the backend terminal while using the website to see API requests and their status codes

## Notes

- Keep the backend terminal running while using the website
- Run `install-all.bat` only when setting up the project or updating dependencies
- Use separate browser windows (normal and incognito) when testing different accounts simultaneously
- Do not upload or commit the `.env` file to GitHub

.env file example:
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_ANON_KEY=YOUR_PUBLISHABLE_OR_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=YOUR_SERVER_SECRET_OR_SERVICE_ROLE_KEY

PORT=3000
CORS_ORIGINS=http://localhost:5500,http://127.0.0.1:5500

LOW_STOCK_THRESHOLD=5

LAUNDRY_DETERGENT_UNITS_PER_LOAD=1
LAUNDRY_CONDITIONER_UNITS_PER_LOAD=1
LAUNDRY_BLEACH_UNITS_PER_LOAD=1

ACS_REQUEST_LOG=1
