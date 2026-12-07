import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import ExcelJS from 'exceljs';
import express from 'express';
import cookieSession from 'cookie-session';
import pg from 'pg';

dotenv.config();

const { Pool } = pg;
const app = express();
const port = Number.parseInt(process.env.PORT || '8000', 10);
const directory = path.dirname(fileURLToPath(import.meta.url));
const databaseUrl = process.env.DATABASE_URL;
const adminUsername = process.env.ADMIN_USERNAME || '';
const adminPassword = process.env.ADMIN_PASSWORD || '';
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const loginFailures = new Map();
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

const pool = databaseUrl
  ? new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 })
  : null;

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(cookieSession({
  name: 'ai_challenge_session',
  keys: [sessionSecret],
  httpOnly: true,
  sameSite: 'strict',
  secure: ['1', 'true', 'yes'].includes(
    (process.env.SESSION_HTTPS_ONLY || '').toLowerCase()
  ),
  maxAge: 8 * 60 * 60 * 1000
}));

app.use((req, res, next) => {
  if (req.path === '/admin' || req.path.startsWith('/api/admin/')) {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  }
  next();
});

function sendError(res, status, detail, headers = {}) {
  res.set(headers).status(status).json({ detail });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateRegistration(value) {
  const allowedFields = new Set([
    'entryType', 'teamName', 'member1Name', 'member1StudentId', 'member1Class',
    'contactEmail', 'contactPhone', 'member2Name', 'member2StudentId',
    'member2Class', 'member3Name', 'member3StudentId', 'member3Class',
    'productName', 'productTopic', 'productFormat'
  ]);
  const limits = {
    teamName: 120,
    member1Name: 120, member1StudentId: 40, member1Class: 120,
    contactEmail: 254, contactPhone: 30,
    member2Name: 120, member2StudentId: 40, member2Class: 120,
    member3Name: 120, member3StudentId: 40, member3Class: 120,
    productName: 200
  };
  const allowedFormats = [
    'Ứng dụng máy tính / điện thoại',
    'Website',
    'Chatbot',
    'Công cụ phân tích dữ liệu',
    'Quy trình tích hợp AI',
    'Prototype có thể vận hành',
    'Hình thức khác'
  ];

  if (!isRecord(value)) return 'Dữ liệu gửi lên không hợp lệ.';
  if (Object.keys(value).some((key) => !allowedFields.has(key))) {
    return 'Dữ liệu gửi lên chứa trường không hợp lệ.';
  }

  const data = {};
  for (const [field, maxLength] of Object.entries(limits)) {
    const raw = value[field] === undefined ? '' : value[field];
    if (typeof raw !== 'string') return `Trường ${field} không hợp lệ.`;
    data[field] = raw.trim();
    if (data[field].length > maxLength) return `Trường ${field} vượt quá độ dài cho phép.`;
  }

  if (typeof value.entryType !== 'string' || !['1', '2', '3'].includes(value.entryType.trim())) {
    return 'Hình thức đăng ký không hợp lệ.';
  }
  data.entryType = value.entryType.trim();
  for (const field of ['member1Name', 'member1StudentId', 'member1Class', 'contactEmail', 'contactPhone', 'productName']) {
    if (!data[field]) return `Vui lòng nhập ${field}.`;
  }
  if (data.contactEmail.length < 3 || data.contactPhone.length < 6) {
    return 'Thông tin đăng ký không hợp lệ.';
  }
  if (
    typeof value.productTopic !== 'string'
    || !['learning', 'community'].includes(value.productTopic.trim())
  ) {
    return 'Chủ đề sản phẩm không hợp lệ.';
  }
  if (typeof value.productFormat !== 'string' || !allowedFormats.includes(value.productFormat.trim())) {
    return 'Hình thức sản phẩm không hợp lệ.';
  }
  data.productTopic = value.productTopic.trim();
  data.productFormat = value.productFormat.trim();

  const memberCount = Number(data.entryType);
  if (memberCount > 1 && !data.teamName) return 'Vui lòng nhập tên đội.';
  for (let number = 2; number <= 3; number += 1) {
    const memberFields = [
      data[`member${number}Name`],
      data[`member${number}StudentId`],
      data[`member${number}Class`]
    ];
    const hasMemberData = memberFields.some(Boolean);
    if (number <= memberCount && memberFields.some((field) => !field)) {
      return `Vui lòng điền đủ thông tin thành viên ${number}.`;
    }
    if (number > memberCount && hasMemberData) {
      return `Thông tin thành viên ${number} không phù hợp với số lượng đội.`;
    }
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.contactEmail)) {
    return 'Email liên hệ không hợp lệ.';
  }
  return data;
}

function validateLogin(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => !['username', 'password'].includes(key))) {
    return null;
  }
  if (
    typeof value.username !== 'string' || typeof value.password !== 'string'
    || !value.username.trim() || !value.password.trim()
    || value.username.trim().length > 128 || value.password.trim().length > 256
  ) {
    return null;
  }
  return { username: value.username.trim(), password: value.password.trim() };
}

function safeEqual(first, second) {
  const firstBuffer = Buffer.from(first);
  const secondBuffer = Buffer.from(second);
  return firstBuffer.length === secondBuffer.length && crypto.timingSafeEqual(firstBuffer, secondBuffer);
}

function requireAdmin(req, res) {
  if (!adminUsername || !req.session || req.session.adminUsername !== adminUsername) {
    sendError(res, 401, 'Vui lòng đăng nhập.');
    return false;
  }
  return true;
}

function requireCsrf(req, res) {
  if (!requireAdmin(req, res)) return false;
  if (!safeEqual(req.get('X-CSRF-Token') || '', req.session.csrfToken || '')) {
    sendError(res, 403, 'Phiên làm việc không hợp lệ. Hãy tải lại trang.');
    return false;
  }
  return true;
}

function loginAttemptsFor(ip) {
  const now = Date.now();
  const attempts = (loginFailures.get(ip) || []).filter(
    (timestamp) => now - timestamp < LOGIN_LOCKOUT_MS
  );
  if (attempts.length) loginFailures.set(ip, attempts);
  else loginFailures.delete(ip);
  return attempts;
}

function getDatabase(res) {
  if (!pool) {
    sendError(res, 503, 'DATABASE_URL chưa được cấu hình.');
    return false;
  }
  return true;
}

function databaseError(res, error, message) {
  console.error(message, error);
  sendError(res, 503, message);
}

function formatId(id) {
  const numericId = Number(id);
  return Number.isSafeInteger(numericId) ? numericId : id;
}

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/register', async (req, res) => {
  const registration = validateRegistration(req.body);
  if (typeof registration === 'string') {
    return sendError(res, 422, registration);
  }
  if (!getDatabase(res)) return;

  const members = Array.from({ length: Number(registration.entryType) }, (_, index) => {
    const number = index + 1;
    return {
      name: registration[`member${number}Name`],
      student_id: registration[`member${number}StudentId`],
      class_name: registration[`member${number}Class`]
    };
  });

  try {
    const result = await pool.query(
      `INSERT INTO registrations (
         created_at, entry_type, team_name, members_json, contact_email,
         contact_phone, product_name, product_topic, product_format
       ) VALUES (now(), $1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        Number(registration.entryType), registration.teamName, JSON.stringify(members),
        registration.contactEmail, registration.contactPhone, registration.productName,
        registration.productTopic, registration.productFormat
      ]
    );
    return res.status(201).json({
      id: formatId(result.rows[0].id),
      message: 'Đăng ký đã được lưu thành công.'
    });
  } catch (error) {
    return databaseError(
      res,
      error,
      'Máy chủ chưa thể kết nối hoặc lưu dữ liệu vào database. Vui lòng thử lại sau.'
    );
  }
});

app.get('/admin', (_req, res) => {
  res.set('Cache-Control', 'no-store').sendFile(path.join(directory, 'admin.html'));
});

app.get('/admin.js', (_req, res) => {
  res.sendFile(path.join(directory, 'admin.js'));
});

app.get('/admin.css', (_req, res) => {
  res.sendFile(path.join(directory, 'admin.css'));
});

app.post('/api/admin/login', (req, res) => {
  const credentials = validateLogin(req.body);
  if (!credentials) return sendError(res, 422, 'Thông tin đăng nhập không hợp lệ.');

  const clientIp = req.ip || 'unknown';
  const attempts = loginAttemptsFor(clientIp);
  if (attempts.length >= LOGIN_FAILURE_LIMIT) {
    return sendError(
      res,
      429,
      'Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút.',
      { 'Retry-After': String(LOGIN_LOCKOUT_MS / 1000) }
    );
  }

  const usernameMatches = safeEqual(credentials.username, adminUsername);
  const passwordMatches = safeEqual(credentials.password, adminPassword);
  if (!adminUsername || !adminPassword || !usernameMatches || !passwordMatches) {
    loginFailures.set(clientIp, [...attempts, Date.now()]);
    return sendError(res, 401, 'Tên đăng nhập hoặc mật khẩu không đúng.');
  }

  loginFailures.delete(clientIp);
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  req.session = { adminUsername, csrfToken };
  return res.json({
    username: adminUsername,
    csrf_token: csrfToken
  });
});

app.post('/api/admin/logout', (req, res) => {
  if (!requireCsrf(req, res)) return;
  req.session = null;
  return res.status(204).end();
});

async function fetchRegistrations(res) {
  if (!getDatabase(res)) return null;
  try {
    const result = await pool.query(
      `SELECT id, created_at, entry_type, team_name, members_json,
              contact_email, contact_phone, product_name, product_topic,
              product_format, soft_copy_submitted
       FROM registrations
       ORDER BY created_at DESC, id DESC`
    );
    return result.rows;
  } catch (error) {
    databaseError(res, error, 'Không thể tải danh sách đăng ký.');
    return null;
  }
}

app.get('/api/admin/registrations', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const rows = await fetchRegistrations(res);
  if (rows === null) return;
  res.json(rows.map((row) => ({
    ...row,
    id: formatId(row.id),
    created_at: row.created_at.toISOString()
  })));
});

app.patch('/api/admin/registrations/:registrationId/soft-copy', async (req, res) => {
  if (!requireCsrf(req, res)) return;
  const id = req.params.registrationId;
  if (!/^[1-9]\d*$/.test(id) || !isRecord(req.body) ||
      Object.keys(req.body).length !== 1 || typeof req.body.submitted !== 'boolean') {
    return sendError(res, 422, 'Dữ liệu cập nhật không hợp lệ.');
  }
  if (!getDatabase(res)) return;

  try {
    const result = await pool.query(
      `UPDATE registrations
       SET soft_copy_submitted = $1
       WHERE id = $2
       RETURNING id, soft_copy_submitted`,
      [req.body.submitted, id]
    );
    if (!result.rows.length) return sendError(res, 404, 'Không tìm thấy đăng ký.');
    return res.json({ ...result.rows[0], id: formatId(result.rows[0].id) });
  } catch (error) {
    return databaseError(res, error, 'Không thể cập nhật trạng thái hồ sơ.');
  }
});

function safeExcelText(value) {
  return typeof value === 'string' && /^\s*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

app.get('/api/admin/registrations/export.xlsx', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const rows = await fetchRegistrations(res);
  if (rows === null) return;

  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Danh sach dang ky');
  worksheet.columns = [
    { header: 'Mã đăng ký', key: 'id' },
    { header: 'Thời gian đăng ký', key: 'created_at' },
    { header: 'Hình thức', key: 'entry_type' },
    { header: 'Tên đội', key: 'team_name' },
    { header: 'Thành viên 1', key: 'member1' },
    { header: 'MSSV 1', key: 'student1' },
    { header: 'Lớp/ngành 1', key: 'class1' },
    { header: 'Thành viên 2', key: 'member2' },
    { header: 'MSSV 2', key: 'student2' },
    { header: 'Lớp/ngành 2', key: 'class2' },
    { header: 'Thành viên 3', key: 'member3' },
    { header: 'MSSV 3', key: 'student3' },
    { header: 'Lớp/ngành 3', key: 'class3' },
    { header: 'Email liên hệ', key: 'contact_email' },
    { header: 'Số điện thoại', key: 'contact_phone' },
    { header: 'Tên sản phẩm', key: 'product_name' },
    { header: 'Chủ đề', key: 'product_topic' },
    { header: 'Hình thức sản phẩm', key: 'product_format' },
    { header: 'Đã nộp hồ sơ bản mềm', key: 'soft_copy_submitted' }
  ];
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF344CB1' }
  };
  worksheet.views = [{ state: 'frozen', ySplit: 1 }];
  worksheet.autoFilter = { from: 'A1', to: `S${rows.length + 1}` };

  const topicLabels = {
    learning: 'Ứng dụng AI trong học tập',
    community: 'Ứng dụng AI phục vụ cộng đồng'
  };
  for (const row of rows) {
    const members = row.members_json;
    const memberColumns = [];
    for (let index = 0; index < 3; index += 1) {
      const member = members[index] || {};
      memberColumns.push(
        safeExcelText(member.name || ''),
        safeExcelText(member.student_id || ''),
        safeExcelText(member.class_name || '')
      );
    }
    worksheet.addRow({
      id: row.id,
      created_at: row.created_at.toISOString(),
      entry_type: `${row.entry_type} thành viên`,
      team_name: safeExcelText(row.team_name),
      member1: memberColumns[0], student1: memberColumns[1], class1: memberColumns[2],
      member2: memberColumns[3], student2: memberColumns[4], class2: memberColumns[5],
      member3: memberColumns[6], student3: memberColumns[7], class3: memberColumns[8],
      contact_email: safeExcelText(row.contact_email),
      contact_phone: safeExcelText(row.contact_phone),
      product_name: safeExcelText(row.product_name),
      product_topic: topicLabels[row.product_topic] || row.product_topic,
      product_format: safeExcelText(row.product_format),
      soft_copy_submitted: row.soft_copy_submitted ? 'Đã nộp' : 'Chưa nộp'
    });
  }

  try {
    const file = await workbook.xlsx.writeBuffer();
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="danh-sach-doi-thi.xlsx"'
    });
    return res.send(file);
  } catch (error) {
    console.error('Could not export registrations', error);
    return sendError(res, 500, 'Không thể xuất danh sách đăng ký.');
  }
});

app.use(express.static(path.join(directory, 'dist'), { index: 'index.html' }));

app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return sendError(res, 400, 'Dữ liệu JSON không hợp lệ.');
  }
  console.error('Unhandled request error', error);
  return sendError(res, 500, 'Đã xảy ra lỗi trên máy chủ.');
});

async function start() {
  if (!pool) throw new Error('DATABASE_URL chưa được cấu hình.');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS registrations (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL,
      entry_type SMALLINT NOT NULL CHECK (entry_type BETWEEN 1 AND 3),
      team_name TEXT NOT NULL,
      members_json JSONB NOT NULL,
      contact_email TEXT NOT NULL,
      contact_phone TEXT NOT NULL,
      product_name TEXT NOT NULL,
      product_topic TEXT NOT NULL,
      product_format TEXT NOT NULL,
      soft_copy_submitted BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);
  await pool.query(`
    ALTER TABLE registrations
    ADD COLUMN IF NOT EXISTS soft_copy_submitted BOOLEAN NOT NULL DEFAULT FALSE
  `);

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`AI Innovation Challenge server listening on port ${port}`);
  });
  const shutdown = () => {
    server.close(async () => {
      if (pool) await pool.end();
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

start().catch(async (error) => {
  console.error('Could not start server', error);
  if (pool) await pool.end();
  process.exitCode = 1;
});
