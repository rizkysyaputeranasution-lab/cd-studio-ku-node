# STUDIO-KU (Full-Stack Node.js + Express + MySQL + EJS)

Aplikasi web full-stack berbasis **100% Node.js (Express + MySQL2 + EJS)** tanpa PHP dan tanpa proses build (`npm run build`). Siap langsung dideploy di VPS / aaPanel.

## Persyaratan
- **Node.js 18+** (disarankan Node.js 20 LTS)
- **MySQL 5.7+ / MariaDB 10.3+**

## Cara Instalasi & Deploy (aaPanel / VPS / Lokal)
1. Ekstrak `studio-ku-node.zip` ke direktori aplikasi Anda.
2. Buat database MySQL baru lalu import file **`database.sql`**.
3. Salin `.env.example` menjadi `.env`, lalu sesuaikan:
   - `PORT` (mis. `3000`)
   - `APP_URL` (mis. `https://domainanda.com`)
   - `SESSION_SECRET` (isi string acak yang kuat)
   - `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASS`
4. Install dependency:
   ```bash
   npm install --omit=dev
   ```
5. Jalankan server:
   ```bash
   npm start
   ```
   *(Di aaPanel: buka **Website -> Node Project -> Add Node Project**, pilih folder proyek ini, pilih run option `start` / `server.js`, lalu aktifkan mapping domain / Reverse Proxy).*
6. Login pertama kali menggunakan akun admin default:
   - **Email:** `admin@studioku.com`
   - **Password:** `admin123`
7. URL Webhook Midtrans: `https://domainanda.com/webhook/midtrans` (alias `/webhook_midtrans.php` juga tetap didukung).
