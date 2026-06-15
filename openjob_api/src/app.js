require('dotenv').config();

const express = require('express');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const fs = require('fs');
const path = require('path');
const pool = require('./db/pool');
const auth = require('./middleware/auth');
const validate = require('./middleware/validate');
const upload = require('./middleware/upload');
const errorHandler = require('./middleware/errorHandler');
const schemas = require('./validators/schemas');
const ClientError = require('./exceptions/ClientError');
const NotFoundError = require('./exceptions/NotFoundError');
const TokenManager = require('./utils/token');

// Cache & Queue utilities
const cache = require('./utils/cache');
const producer = require('./utils/producer');

const app = express();

app.use(express.json());
app.use('/uploads', express.static('uploads'));

const asyncHandler = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (error) {
    next(error);
  }
};

const rowOr404 = (result, message) => {
  if (!result.rowCount) {
    throw new NotFoundError(message);
  }
  return result.rows[0];
};

const mapCompany = (row) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  website: row.website,
  location: row.location,
  created_at: row.created_at
});

const mapJob = (row) => ({
  id: row.id,
  title: row.title,
  company_id: row.company_id,
  category_id: row.category_id,
  description: row.description,
  location: row.location,
  type: row.type,
  salary_min: row.salary_min,
  salary_max: row.salary_max,
  is_open: row.is_open,
  created_at: row.created_at,
  company_name: row.company_name,
  category_name: row.category_name
});


const jobSelect = `
  SELECT jobs.*, companies.name AS company_name, categories.name AS category_name
  FROM jobs
  JOIN companies ON companies.id = jobs.company_id
  JOIN categories ON categories.id = jobs.category_id
`;

app.get('/', (req, res) => {
  res.json({
    status: 'success',
    message: 'OpenJob RESTful API V2'
  });
});

app.post('/users', validate(schemas.user), asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;
  const id = `user-${nanoid(16)}`;
  const hashedPassword = await bcrypt.hash(password, 10);

  await pool.query(
    'INSERT INTO users (id, name, email, password) VALUES ($1, $2, $3, $4)',
    [id, name, email, hashedPassword]
  );

  res.status(201).json({
    status: 'success',
    message: 'User berhasil ditambahkan',
    data: { userId: id, id }
  });
}));

app.get('/users/:id', asyncHandler(async (req, res) => {
  const cacheKey = `user:${req.params.id}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: cached });
  }

  const result = await pool.query(
    'SELECT id, name, email, created_at AS "createdAt", updated_at AS "updatedAt" FROM users WHERE id = $1',
    [req.params.id]
  );

  const user = rowOr404(result, 'User tidak ditemukan');
  await cache.set(cacheKey, user, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({
    status: 'success',
    data: user
  });
}));

// Added user update endpoint for cache invalidation compliance
app.put('/users/:id', auth, validate(schemas.user), asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;
  const hashedPassword = await bcrypt.hash(password, 10);
  const result = await pool.query(
    'UPDATE users SET name = $1, email = $2, password = $3, updated_at = current_timestamp WHERE id = $4 RETURNING id',
    [name, email, hashedPassword, req.params.id]
  );
  rowOr404(result, 'User tidak ditemukan');
  await cache.del(`user:${req.params.id}`);

  res.json({ status: 'success', message: 'User berhasil diperbarui' });
}));

app.post('/authentications', validate(schemas.login), asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const result = await pool.query('SELECT id, password FROM users WHERE email = $1', [email]);
  if (!result.rowCount) {
    throw new ClientError('Email atau password salah', 401);
  }
  const user = result.rows[0];
  const match = await bcrypt.compare(password, user.password);

  if (!match) {
    throw new ClientError('Email atau password salah', 401);
  }

  const accessToken = TokenManager.generateAccessToken({ id: user.id });
  const refreshToken = TokenManager.generateRefreshToken({ id: user.id });
  await pool.query('INSERT INTO authentications (token) VALUES ($1)', [refreshToken]);

  res.status(200).json({
    status: 'success',
    message: 'Authentication berhasil ditambahkan',
    data: { accessToken, refreshToken }
  });
}));

app.put('/authentications', validate(schemas.refresh), asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;
  const stored = await pool.query('SELECT token FROM authentications WHERE token = $1', [refreshToken]);

  if (!stored.rowCount) {
    throw new ClientError('Refresh token tidak ditemukan di database', 400);
  }

  const payload = TokenManager.verifyRefreshToken(refreshToken);
  const accessToken = TokenManager.generateAccessToken({ id: payload.id });

  res.json({
    status: 'success',
    message: 'Access token berhasil diperbarui',
    data: { accessToken }
  });
}));

app.delete('/authentications', auth, validate(schemas.refresh), asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM authentications WHERE token = $1', [req.body.refreshToken]);

  if (!result.rowCount) {
    throw new ClientError('Refresh token tidak ditemukan di database', 400);
  }

  res.json({
    status: 'success',
    message: 'Refresh token berhasil dihapus'
  });
}));

app.get('/companies', asyncHandler(async (req, res) => {
  const cacheKey = 'company:list';
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: { companies: cached } });
  }

  const result = await pool.query('SELECT * FROM companies ORDER BY created_at DESC');
  const mappedCompanies = result.rows.map(mapCompany);
  await cache.set(cacheKey, mappedCompanies, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({ status: 'success', data: { companies: mappedCompanies } });
}));

app.get('/companies/:id', asyncHandler(async (req, res) => {
  const cacheKey = `company:${req.params.id}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: cached });
  }

  const result = await pool.query('SELECT * FROM companies WHERE id = $1', [req.params.id]);
  const company = rowOr404(result, 'Company tidak ditemukan');
  await cache.set(cacheKey, company, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({ status: 'success', data: company });
}));

app.post('/companies', auth, validate(schemas.company), asyncHandler(async (req, res) => {
  const id = `company-${nanoid(16)}`;
  const { name, description, website, location } = req.body;
  await pool.query(
    'INSERT INTO companies (id, name, description, website, location) VALUES ($1, $2, $3, $4, $5)',
    [id, name, description, website, location]
  );

  // Invalidate company list and any individual company caches
  await cache.delPattern('company:*');

  res.status(201).json({ status: 'success', message: 'Company berhasil ditambahkan', data: { companyId: id, id } });
}));

app.put('/companies/:id', auth, validate(schemas.company), asyncHandler(async (req, res) => {
  const { name, description, website, location } = req.body;
  const result = await pool.query(
    'UPDATE companies SET name = $1, description = $2, website = $3, location = $4, updated_at = current_timestamp WHERE id = $5 RETURNING id',
    [name, description, website, location, req.params.id]
  );
  rowOr404(result, 'Company tidak ditemukan');

  // Invalidate individual company cache and list cache
  await cache.del(`company:${req.params.id}`);
  await cache.del('company:list');

  res.json({ status: 'success', message: 'Company berhasil diperbarui' });
}));

app.delete('/companies/:id', auth, asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM companies WHERE id = $1', [req.params.id]);
  rowOr404(result, 'Company tidak ditemukan');

  // Invalidate individual company cache and list cache
  await cache.del(`company:${req.params.id}`);
  await cache.del('company:list');

  res.json({ status: 'success', message: 'Company berhasil dihapus' });
}));

app.get('/categories', asyncHandler(async (req, res) => {
  const result = await pool.query('SELECT * FROM categories ORDER BY name ASC');
  res.json({ status: 'success', data: { categories: result.rows } });
}));

app.get('/categories/:id', asyncHandler(async (req, res) => {
  const result = await pool.query('SELECT * FROM categories WHERE id = $1', [req.params.id]);
  res.json({ status: 'success', data: rowOr404(result, 'Category tidak ditemukan') });
}));

app.post('/categories', auth, validate(schemas.category), asyncHandler(async (req, res) => {
  const id = `category-${nanoid(16)}`;
  await pool.query('INSERT INTO categories (id, name) VALUES ($1, $2)', [id, req.body.name]);
  res.status(201).json({ status: 'success', message: 'Category berhasil ditambahkan', data: { categoryId: id, id } });
}));

app.put('/categories/:id', auth, validate(schemas.category), asyncHandler(async (req, res) => {
  const result = await pool.query(
    'UPDATE categories SET name = $1, updated_at = current_timestamp WHERE id = $2 RETURNING id',
    [req.body.name, req.params.id]
  );
  rowOr404(result, 'Category tidak ditemukan');
  res.json({ status: 'success', message: 'Category berhasil diperbarui' });
}));

app.delete('/categories/:id', auth, asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM categories WHERE id = $1', [req.params.id]);
  rowOr404(result, 'Category tidak ditemukan');
  res.json({ status: 'success', message: 'Category berhasil dihapus' });
}));

app.get('/jobs', asyncHandler(async (req, res) => {
  const values = [];
  const filters = [];

  if (req.query.title) {
    values.push(`%${req.query.title}%`);
    filters.push(`jobs.title ILIKE $${values.length}`);
  }

  if (req.query['company-name']) {
    values.push(`%${req.query['company-name']}%`);
    filters.push(`companies.name ILIKE $${values.length}`);
  }

  const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
  const result = await pool.query(`${jobSelect}${where} ORDER BY jobs.created_at DESC`, values);
  res.json({ status: 'success', data: { jobs: result.rows.map(mapJob) } });
}));

app.get('/jobs/company/:companyId', asyncHandler(async (req, res) => {
  const result = await pool.query(`${jobSelect} WHERE jobs.company_id = $1 ORDER BY jobs.created_at DESC`, [req.params.companyId]);
  res.json({ status: 'success', data: { jobs: result.rows.map(mapJob) } });
}));

app.get('/jobs/category/:categoryId', asyncHandler(async (req, res) => {
  const result = await pool.query(`${jobSelect} WHERE jobs.category_id = $1 ORDER BY jobs.created_at DESC`, [req.params.categoryId]);
  res.json({ status: 'success', data: { jobs: result.rows.map(mapJob) } });
}));

app.get('/jobs/:id', asyncHandler(async (req, res) => {
  const result = await pool.query(`${jobSelect} WHERE jobs.id = $1`, [req.params.id]);
  res.json({ status: 'success', data: mapJob(rowOr404(result, 'Job tidak ditemukan')) });
}));

app.post('/jobs', auth, validate(schemas.createJob), asyncHandler(async (req, res) => {
  const id = `job-${nanoid(16)}`;
  const {
    title,
    company_id,
    category_id,
    description,
    location_city,
    job_type,
    salary_min,
    salary_max,
    status
  } = req.body;

  const is_open = status !== undefined ? (status === 'open') : true;
  const type = job_type || 'full-time';
  const location = location_city || null;

  // Added created_by column to insertion to track job creator
  await pool.query(
    `INSERT INTO jobs
     (id, title, company_id, category_id, description, location, type, salary_min, salary_max, is_open, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, title, company_id, category_id, description, location, type, salary_min || null, salary_max || null, is_open, req.auth.id]
  );

  res.status(201).json({ status: 'success', message: 'Job berhasil ditambahkan', data: { jobId: id, id } });
}));

app.put('/jobs/:id', auth, validate(schemas.updateJob), asyncHandler(async (req, res) => {
  const existingJob = await pool.query('SELECT * FROM jobs WHERE id = $1', [req.params.id]);
  if (!existingJob.rowCount) {
    throw new NotFoundError('Job tidak ditemukan');
  }
  const job = existingJob.rows[0];

  const title = req.body.title !== undefined ? req.body.title : job.title;
  const company_id = req.body.company_id !== undefined ? req.body.company_id : job.company_id;
  const category_id = req.body.category_id !== undefined ? req.body.category_id : job.category_id;
  const description = req.body.description !== undefined ? req.body.description : job.description;
  const location = req.body.location_city !== undefined ? req.body.location_city : job.location;
  const type = req.body.job_type !== undefined ? req.body.job_type : job.type;
  const salary_min = req.body.salary_min !== undefined ? req.body.salary_min : job.salary_min;
  const salary_max = req.body.salary_max !== undefined ? req.body.salary_max : job.salary_max;
  const is_open = req.body.status !== undefined ? (req.body.status === 'open') : job.is_open;

  const result = await pool.query(
    `UPDATE jobs SET title = $1, company_id = $2, category_id = $3, description = $4,
     location = $5, type = $6, salary_min = $7, salary_max = $8, is_open = $9,
     updated_at = current_timestamp WHERE id = $10 RETURNING id`,
    [title, company_id, category_id, description, location, type, salary_min, salary_max, is_open, req.params.id]
  );

  rowOr404(result, 'Job tidak ditemukan');
  res.json({ status: 'success', message: 'Job berhasil diperbarui' });
}));

app.delete('/jobs/:id', auth, asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM jobs WHERE id = $1', [req.params.id]);
  rowOr404(result, 'Job tidak ditemukan');
  res.json({ status: 'success', message: 'Job berhasil dihapus' });
}));

app.get('/profile', auth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    'SELECT id, name, email, created_at AS "createdAt", updated_at AS "updatedAt" FROM users WHERE id = $1',
    [req.auth.id]
  );
  const user = rowOr404(result, 'Profile tidak ditemukan');
  res.json({ status: 'success', data: { ...user, role: 'user' } });
}));

app.get('/profile/applications', auth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT
      applications.id AS id,
      applications.user_id AS user_id,
      applications.job_id AS job_id,
      applications.status AS status,
      applications.cover_letter AS cover_letter,
      applications.created_at AS created_at,
      applications.updated_at AS updated_at,
      jobs.title AS title,
      jobs.description AS description,
      jobs.location AS location,
      jobs.type AS type,
      jobs.salary_min AS salary_min,
      jobs.salary_max AS salary_max,
      companies.name AS company_name,
      categories.name AS category_name
     FROM applications
     LEFT JOIN jobs ON applications.job_id = jobs.id
     LEFT JOIN companies ON jobs.company_id = companies.id
     LEFT JOIN categories ON jobs.category_id = categories.id
     WHERE applications.user_id = $1
     ORDER BY applications.created_at DESC`,
    [req.auth.id]
  );
  res.json({ status: 'success', data: { applications: result.rows } });
}));

app.get('/profile/bookmarks', auth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT bookmarks.*, jobs.title AS job_title
     FROM bookmarks JOIN jobs ON jobs.id = bookmarks.job_id
     WHERE bookmarks.user_id = $1 ORDER BY bookmarks.created_at DESC`,
    [req.auth.id]
  );
  res.json({ status: 'success', data: { bookmarks: result.rows } });
}));

app.post('/applications', auth, validate(schemas.application), asyncHandler(async (req, res) => {
  const id = `application-${nanoid(16)}`;
  const { job_id, cover_letter, status } = req.body;
  const applicationStatus = status || 'submitted';

  await pool.query(
    'INSERT INTO applications (id, user_id, job_id, status, cover_letter) VALUES ($1, $2, $3, $4, $5)',
    [id, req.auth.id, job_id, applicationStatus, cover_letter || null]
  );

  // Invalidate applications list cache for the user and for the job
  await cache.del(`user-applications:${req.auth.id}`);
  await cache.del(`job-applications:${job_id}`);

  // Publish background event to RabbitMQ
  producer.publishMessage({ application_id: id }).catch(err => console.error('RabbitMQ Publish Error:', err));

  res.status(201).json({
    status: 'success',
    message: 'Application berhasil ditambahkan',
    data: {
      id,
      applicationId: id,
      user_id: req.auth.id,
      job_id,
      status: applicationStatus
    }
  });
}));

app.get('/applications', auth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT
      applications.id AS id,
      applications.user_id AS user_id,
      applications.job_id AS job_id,
      applications.status AS status,
      applications.cover_letter AS cover_letter,
      applications.created_at AS created_at,
      applications.updated_at AS updated_at,
      jobs.title AS job_title,
      jobs.description AS job_description,
      companies.name AS company_name,
      categories.name AS category_name,
      users.name AS user_name,
      users.email AS user_email
     FROM applications
     LEFT JOIN jobs ON applications.job_id = jobs.id
     LEFT JOIN users ON applications.user_id = users.id
     LEFT JOIN companies ON jobs.company_id = companies.id
     LEFT JOIN categories ON jobs.category_id = categories.id
     ORDER BY applications.created_at DESC`
  );
  res.json({ status: 'success', data: { applications: result.rows } });
}));

app.get('/applications/user/:userId', auth, asyncHandler(async (req, res) => {
  const cacheKey = `user-applications:${req.params.userId}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: { applications: cached } });
  }

  const result = await pool.query(
    `SELECT
      applications.id AS id,
      applications.user_id AS user_id,
      applications.job_id AS job_id,
      applications.status AS status,
      applications.cover_letter AS cover_letter,
      applications.created_at AS created_at,
      applications.updated_at AS updated_at,
      jobs.title AS job_title,
      jobs.description AS job_description,
      companies.name AS company_name,
      categories.name AS category_name,
      users.name AS user_name,
      users.email AS user_email
     FROM applications
     LEFT JOIN jobs ON applications.job_id = jobs.id
     LEFT JOIN users ON applications.user_id = users.id
     LEFT JOIN companies ON jobs.company_id = companies.id
     LEFT JOIN categories ON jobs.category_id = categories.id
     WHERE applications.user_id = $1
     ORDER BY applications.created_at DESC`,
    [req.params.userId]
  );
  await cache.set(cacheKey, result.rows, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({ status: 'success', data: { applications: result.rows } });
}));

app.get('/applications/job/:jobId', auth, asyncHandler(async (req, res) => {
  const cacheKey = `job-applications:${req.params.jobId}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: { applications: cached } });
  }

  const result = await pool.query(
    `SELECT
      applications.id AS id,
      applications.user_id AS user_id,
      applications.job_id AS job_id,
      applications.status AS status,
      applications.cover_letter AS cover_letter,
      applications.created_at AS created_at,
      applications.updated_at AS updated_at,
      jobs.title AS job_title,
      jobs.description AS job_description,
      companies.name AS company_name,
      categories.name AS category_name,
      users.name AS user_name,
      users.email AS user_email
     FROM applications
     LEFT JOIN jobs ON applications.job_id = jobs.id
     LEFT JOIN users ON applications.user_id = users.id
     LEFT JOIN companies ON jobs.company_id = companies.id
     LEFT JOIN categories ON jobs.category_id = categories.id
     WHERE applications.job_id = $1
     ORDER BY applications.created_at DESC`,
    [req.params.jobId]
  );
  await cache.set(cacheKey, result.rows, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({ status: 'success', data: { applications: result.rows } });
}));

app.get('/applications/:id', auth, asyncHandler(async (req, res) => {
  const cacheKey = `application:${req.params.id}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: cached });
  }

  const result = await pool.query('SELECT * FROM applications WHERE id = $1', [req.params.id]);
  const application = rowOr404(result, 'Application tidak ditemukan');
  await cache.set(cacheKey, application, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({ status: 'success', data: application });
}));

app.put('/applications/:id', auth, validate(schemas.applicationStatus), asyncHandler(async (req, res) => {
  const existing = await pool.query('SELECT user_id, job_id FROM applications WHERE id = $1', [req.params.id]);
  rowOr404(existing, 'Application tidak ditemukan');
  const { user_id, job_id } = existing.rows[0];

  const result = await pool.query(
    'UPDATE applications SET status = $1, updated_at = current_timestamp WHERE id = $2 RETURNING id',
    [req.body.status, req.params.id]
  );
  rowOr404(result, 'Application tidak ditemukan');

  // Invalidate caches
  await cache.del(`application:${req.params.id}`);
  await cache.del(`user-applications:${user_id}`);
  await cache.del(`job-applications:${job_id}`);

  res.json({ status: 'success', message: 'Application berhasil diperbarui' });
}));

app.delete('/applications/:id', auth, asyncHandler(async (req, res) => {
  const existing = await pool.query('SELECT user_id, job_id FROM applications WHERE id = $1', [req.params.id]);
  rowOr404(existing, 'Application tidak ditemukan');
  const { user_id, job_id } = existing.rows[0];

  await pool.query('DELETE FROM applications WHERE id = $1', [req.params.id]);

  // Invalidate caches
  await cache.del(`application:${req.params.id}`);
  await cache.del(`user-applications:${user_id}`);
  await cache.del(`job-applications:${job_id}`);

  res.json({ status: 'success', message: 'Application berhasil dihapus' });
}));

app.post('/jobs/:jobId/bookmark', auth, asyncHandler(async (req, res) => {
  const id = `bookmark-${nanoid(16)}`;
  await pool.query(
    'INSERT INTO bookmarks (id, user_id, job_id) VALUES ($1, $2, $3)',
    [id, req.auth.id, req.params.jobId]
  );

  // Invalidate bookmarks cache
  await cache.del(`bookmark:${req.auth.id}`);

  res.status(201).json({ status: 'success', message: 'Bookmark berhasil ditambahkan', data: { bookmarkId: id, id } });
}));

app.get('/jobs/:jobId/bookmark/:id', auth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    'SELECT * FROM bookmarks WHERE id = $1 AND job_id = $2',
    [req.params.id, req.params.jobId]
  );
  res.json({ status: 'success', data: rowOr404(result, 'Bookmark tidak ditemukan') });
}));

app.delete('/jobs/:jobId/bookmark', auth, asyncHandler(async (req, res) => {
  const result = await pool.query(
    'DELETE FROM bookmarks WHERE user_id = $1 AND job_id = $2 RETURNING id',
    [req.auth.id, req.params.jobId]
  );
  rowOr404(result, 'Bookmark tidak ditemukan');

  // Invalidate bookmarks cache
  await cache.del(`bookmark:${req.auth.id}`);

  res.json({ status: 'success', message: 'Bookmark berhasil dihapus' });
}));

app.get('/bookmarks', auth, asyncHandler(async (req, res) => {
  const cacheKey = `bookmark:${req.auth.id}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.setHeader('X-Data-Source', 'cache');
    return res.json({ status: 'success', data: { bookmarks: cached } });
  }

  const result = await pool.query(
    `SELECT
      bookmarks.id AS id,
      bookmarks.user_id AS user_id,
      bookmarks.job_id AS job_id,
      bookmarks.created_at AS created_at,
      jobs.title AS title,
      jobs.company_id AS company_id,
      jobs.category_id AS category_id,
      jobs.description AS description,
      jobs.location AS location,
      jobs.type AS type,
      jobs.salary_min AS salary_min,
      jobs.salary_max AS salary_max,
      jobs.is_open AS is_open,
      jobs.created_at AS job_created_at,
      jobs.updated_at AS job_updated_at,
      jobs.created_by AS created_by,
      companies.name AS company_name,
      categories.name AS category_name
     FROM bookmarks
     LEFT JOIN jobs ON bookmarks.job_id = jobs.id
     LEFT JOIN companies ON jobs.company_id = companies.id
     LEFT JOIN categories ON jobs.category_id = categories.id
     WHERE bookmarks.user_id = $1
     ORDER BY bookmarks.created_at DESC`,
    [req.auth.id]
  );
  await cache.set(cacheKey, result.rows, 3600);
  res.setHeader('X-Data-Source', 'database');

  res.json({ status: 'success', data: { bookmarks: result.rows } });
}));

app.get('/documents', asyncHandler(async (req, res) => {
  const result = await pool.query('SELECT * FROM documents ORDER BY created_at DESC');
  res.json({ status: 'success', data: { documents: result.rows } });
}));

app.get('/documents/:id', asyncHandler(async (req, res) => {
  const result = await pool.query('SELECT * FROM documents WHERE id = $1', [req.params.id]);
  const document = rowOr404(result, 'Document tidak ditemukan');

  const filePath = path.join(__dirname, '..', document.url);

  if (!fs.existsSync(filePath)) {
    throw new NotFoundError('File tidak ditemukan');
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${document.name}"`);
  res.sendFile(filePath);
}));

app.post('/documents', auth, upload.single('document'), asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new ClientError('File is required');
  }

  const id = `document-${nanoid(16)}`;
  const url = `/uploads/${req.file.filename}`;

  await pool.query(
    'INSERT INTO documents (id, user_id, name, url, mime_type, size) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, req.auth.id, req.file.originalname, url, req.file.mimetype, req.file.size]
  );

  res.status(201).json({
    status: 'success',
    message: 'Document uploaded successfully',
    data: {
      documentId: id,
      filename: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size
    }
  });
}));

app.delete('/documents/:id', auth, asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM documents WHERE id = $1', [req.params.id]);
  rowOr404(result, 'Document tidak ditemukan');
  res.json({ status: 'success', message: 'Document berhasil dihapus' });
}));

app.use(errorHandler);

module.exports = app;
