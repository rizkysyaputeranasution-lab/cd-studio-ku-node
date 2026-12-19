const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const env = require('./env');

const rawPool = mysql.createPool({
  host: env.DB_HOST,
  port: env.DB_PORT,
  database: env.DB_NAME,
  user: env.DB_USER,
  password: env.DB_PASS,
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: 15,
  queueLimit: 0,
  connectTimeout: 2000,
  dateStrings: true,
});

let useMock = false;
let seeded = false;

function nowSql() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const mockStore = {
  users: [],
  settings: new Map(),
  promos: [
    { id: 1, name: 'Starter 20 Credit', credits: 20, bonus_credits: 0, price_idr: 30000, discount_percent: 0, discount_quota: 0, discount_used: 0, promo_label: '', badge: 'Populer', is_active: 1, sort_order: 1, created_at: nowSql() },
    { id: 2, name: 'Creator 50 Credit', credits: 50, bonus_credits: 5, price_idr: 70000, discount_percent: 0, discount_quota: 0, discount_used: 0, promo_label: '', badge: 'Hemat +5 Bonus', is_active: 1, sort_order: 2, created_at: nowSql() },
    { id: 3, name: 'Pro 100 Credit', credits: 100, bonus_credits: 15, price_idr: 135000, discount_percent: 0, discount_quota: 0, discount_used: 0, promo_label: '', badge: 'Best Value', is_active: 1, sort_order: 3, created_at: nowSql() },
  ],
  tunnels: [
    { id: 1, name: 'Worker #1', url: env.DEFAULT_TUNNEL_URL, provider: 'comfy_tunnel', api_key: null, is_active: 1, priority: 1, created_at: nowSql() },
  ],
  missions: [
    { id: 1, code: 'daily_checkin', title: 'Check-In Harian', description: 'Masuk setiap hari dan klaim credit gratis harian (1x per hari per perangkat & IP).', reward_credits: 1, target_credits: 0, mission_type: 'daily_checkin', target_url: null, cooldown_hours: 24, require_approval: 0, is_active: 1, sort_order: 1 },
    { id: 2, code: 'first_generate', title: 'Buat Video Pertama', description: 'Selesaikan minimal 1 kali generate video di Studio untuk membuka hadiah ini.', reward_credits: 2, target_credits: 0, mission_type: 'action_generate', target_url: null, cooldown_hours: 0, require_approval: 0, is_active: 1, sort_order: 2 },
    { id: 3, code: 'share_video', title: 'Bagikan Video ke Publik', description: 'Buat link bagikan publik pada salah satu video hasil render Anda.', reward_credits: 2, target_credits: 0, mission_type: 'action_share', target_url: null, cooldown_hours: 0, require_approval: 0, is_active: 1, sort_order: 3 },
    { id: 4, code: 'invite_friend', title: 'Undang 1 Teman Aktif', description: 'Ajak minimal 1 teman mendaftar melalui link referral username Anda.', reward_credits: 3, target_credits: 0, mission_type: 'action_referral', target_url: null, cooldown_hours: 0, require_approval: 0, is_active: 1, sort_order: 4 },
  ],
  mission_claims: [],
  generations: [],
  topups: [],
  credit_logs: [],
  saved_prompts: [],
  prompt_examples: [],
  member_messages: [],
  user_refs: [],
  free_credit_claims: [],
};

async function initMockData() {
  if (mockStore.users.length > 0) return;
  const hash = await bcrypt.hash(env.DEFAULT_ADMIN_PASSWORD, 10);
  mockStore.users.push({
    id: 1,
    name: 'admin',
    email: env.DEFAULT_ADMIN_EMAIL,
    google_id: null,
    password_hash: hash,
    role: 'admin',
    status: 'active',
    credits: 100,
    bonus_credits: 0,
    bonus_expires_at: null,
    plan_type: 'pro',
    pro_expires_at: null,
    reg_ip: '127.0.0.1',
    device_hash: null,
    referral_code: 'admin',
    referred_by: null,
    avatar_path: null,
    created_at: nowSql(),
    updated_at: nowSql(),
  });
}

async function mockQuery(sql, params = []) {
  const q = String(sql || '').trim();
  const ql = q.toLowerCase();

  // Settings
  if (ql.includes('from settings')) {
    const rows = Array.from(mockStore.settings.entries()).map(([setting_key, setting_value]) => ({
      setting_key,
      setting_value,
    }));
    return [rows, []];
  }
  if (ql.startsWith('insert') && ql.includes('into settings')) {
    if (params.length >= 2) {
      mockStore.settings.set(String(params[0]), String(params[1] ?? ''));
    }
    return [{ affectedRows: 1, insertId: 0 }, []];
  }

  // Users
  if (ql.startsWith('select') && /\bfrom\s+users\b/.test(ql)) {
    if (ql.includes('count(*)')) {
      const cnt = ql.includes("role = 'admin'")
        ? mockStore.users.filter((u) => u.role === 'admin').length
        : mockStore.users.length;
      return [[{ cnt, total: cnt }], []];
    }
    if (ql.includes('where id = ?')) {
      const id = Number(params[0]);
      return [mockStore.users.filter((u) => Number(u.id) === id).map((u) => ({ ...u })), []];
    }
    if (ql.includes('lower(email) = lower(?)') || ql.includes('lower(name) = lower(?)')) {
      const p0 = String(params[0] || '').toLowerCase();
      const p1 = String(params[1] ?? params[0] ?? '').toLowerCase();
      const matched = mockStore.users.filter(
        (u) =>
          String(u.email || '').toLowerCase() === p0 ||
          String(u.name || '').toLowerCase() === p1 ||
          String(u.referral_code || '').toLowerCase() === p1
      );
      return [matched.map((u) => ({ ...u })), []];
    }
    return [mockStore.users.map((u) => ({ ...u })), []];
  }

  // Promos
  if (ql.startsWith('select') && /\bfrom\s+promos\b/.test(ql)) {
    let rows = mockStore.promos.map((p) => ({ ...p }));
    if (ql.includes('is_active = 1')) rows = rows.filter((p) => Number(p.is_active) === 1);
    if (ql.includes('where id = ?')) rows = rows.filter((p) => Number(p.id) === Number(params[0]));
    return [rows, []];
  }

  // Tunnels
  if (ql.startsWith('select') && /\bfrom\s+tunnels\b/.test(ql)) {
    let rows = mockStore.tunnels.map((t) => ({ ...t }));
    if (ql.includes('is_active = 1')) rows = rows.filter((t) => Number(t.is_active) === 1);
    if (ql.includes('where id = ?')) rows = rows.filter((t) => Number(t.id) === Number(params[0]));
    return [rows, []];
  }

  // Missions
  if (ql.startsWith('select') && /\bfrom\s+missions\b/.test(ql)) {
    let rows = mockStore.missions.map((m) => ({ ...m }));
    if (ql.includes('is_active = 1')) rows = rows.filter((m) => Number(m.is_active) === 1);
    if (ql.includes('where id = ?')) rows = rows.filter((m) => Number(m.id) === Number(params[0]));
    return [rows, []];
  }

  // Aggregate SELECT fallback (COUNT / SUM)
  if (ql.startsWith('select') && (ql.includes('count(') || ql.includes('sum('))) {
    return [[{ cnt: 0, total: 0, c: 0, unread: 0, total_credits: 0, paid_count: 0, total_idr: 0 }], []];
  }

  // Generic SELECT fallback
  if (ql.startsWith('select')) {
    return [[], []];
  }

  // Generic INSERT / UPDATE / DELETE fallback
  return [{ affectedRows: 1, insertId: Date.now() % 100000 }, []];
}

const mockConnection = {
  query: mockQuery,
  execute: mockQuery,
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
};

const pool = {
  async query(sql, params) {
    if (useMock) return mockQuery(sql, params);
    try {
      return await rawPool.query(sql, params);
    } catch (err) {
      if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST'].includes(err.code)) {
        useMock = true;
        await initMockData();
        return mockQuery(sql, params);
      }
      throw err;
    }
  },
  async execute(sql, params) {
    return pool.query(sql, params);
  },
  async getConnection() {
    if (useMock) return mockConnection;
    try {
      return await rawPool.getConnection();
    } catch (err) {
      if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST'].includes(err.code)) {
        useMock = true;
        await initMockData();
        return mockConnection;
      }
      throw err;
    }
  },
};

async function initDatabase() {
  if (seeded) return;
  seeded = true;
  try {
    const [rows] = await rawPool.query("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'");
    if ((rows[0]?.cnt || 0) === 0) {
      const hash = await bcrypt.hash(env.DEFAULT_ADMIN_PASSWORD, 10);
      await rawPool.query(
        "INSERT IGNORE INTO users (name, email, password_hash, role, status, credits) VALUES (?, ?, ?, 'admin', 'active', 100)",
        ['admin', env.DEFAULT_ADMIN_EMAIL, hash]
      );
    }
  } catch (err) {
    useMock = true;
    await initMockData();
    console.warn('[DB] MySQL tidak terhubung — mode in-memory mock aktif:', err.message);
  }
}

module.exports = { pool, initDatabase };
