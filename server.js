const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const db = new Database('planner.db');

// ===== СОЗДАНИЕ ТАБЛИЦ =====
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    color TEXT DEFAULT '#3498db',
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    category_id INTEGER,
    title TEXT NOT NULL,
    description TEXT,
    deadline DATETIME,
    priority TEXT DEFAULT 'medium',
    status TEXT DEFAULT 'todo',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (category_id) REFERENCES categories(id)
  );

  CREATE TABLE IF NOT EXISTS subtasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    is_done INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (task_id) REFERENCES tasks(id)
  );
`);

// ===== НАСТРОЙКИ EXPRESS =====
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// ===== ОБЁРТКА ДЛЯ РЕНДЕРА С LAYOUT =====
const ejs = require('ejs');
const fs = require('fs');
const originalRender = app.response.render;
app.response.render = function(view, options, callback) {
  const res = this;
  const req = res.req;
  // Страницы, которые НЕ оборачиваются в layout
  const standalone = ['login', 'register'];
  if (standalone.includes(view)) {
    return originalRender.call(res, view, options, callback);
  }
  // Сначала рендерим саму страницу, потом вставляем в layout
  const viewPath = path.join(__dirname, 'views', view + '.ejs');
  const mergedOptions = Object.assign({}, res.locals, options);
  ejs.renderFile(viewPath, mergedOptions, (err, pageHtml) => {
    if (err) return callback ? callback(err) : res.status(500).send(err.message);
    const layoutOptions = Object.assign({}, mergedOptions, { body: pageHtml, pageTitle: mergedOptions.pageTitle || 'Планировщик' });
    originalRender.call(res, 'layout', layoutOptions, callback);
  });
};
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static('public'));
app.use(cookieParser());
app.use(session({
  secret: 'super-secret-key-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

// Глобально пробрасываем тему в шаблоны
app.use((req, res, next) => {
  res.locals.theme = req.cookies.theme || 'light';
  next();
});

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.redirect('/login');
  next();
}

// ===== ХЕЛПЕРЫ =====
function getUser(userId) {
  return db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(userId);
}

function getCategories(userId) {
  return db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY name').all(userId);
}


// Добавляет к каждой задаче информацию о прогрессе подзадач
function attachSubtaskProgress(tasks) {
  return tasks.map(task => {
    const counts = db.prepare(`
      SELECT COUNT(*) as total, SUM(is_done) as done
      FROM subtasks WHERE task_id = ?
    `).get(task.id);
    return {
      ...task,
      subtaskTotal: counts.total || 0,
      subtaskDone: counts.done || 0
    };
  });
}


function getStats(userId) {
  const todayStart = new Date(); todayStart.setHours(0,0,0,0);
  const todayEnd = new Date(); todayEnd.setHours(23,59,59,999);
  const now = new Date().toISOString();

  const todayCount = db.prepare(`
    SELECT COUNT(*) as c FROM tasks 
    WHERE user_id = ? AND deadline BETWEEN ? AND ?
  `).get(userId, todayStart.toISOString(), todayEnd.toISOString()).c;

  const doneCount = db.prepare(`
    SELECT COUNT(*) as c FROM tasks WHERE user_id = ? AND status = 'done'
  `).get(userId).c;

  const overdueCount = db.prepare(`
    SELECT COUNT(*) as c FROM tasks 
    WHERE user_id = ? AND status = 'todo' AND deadline IS NOT NULL AND deadline < ?
  `).get(userId, now).c;

  const totalCount = db.prepare(`
    SELECT COUNT(*) as c FROM tasks WHERE user_id = ?
  `).get(userId).c;

  return { todayCount, doneCount, overdueCount, totalCount };
}

// ===== АВТОРИЗАЦИЯ =====
app.get('/register', (req, res) => res.render('register', { error: null }));

app.post('/register', (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !password || !name) return res.render('register', { error: 'Заполните все поля' });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const result = db.prepare('INSERT INTO users (email, password, name) VALUES (?, ?, ?)').run(email, hash, name);
    req.session.userId = result.lastInsertRowid;
    res.redirect('/');
  } catch (e) {
    res.render('register', { error: 'Email уже занят' });
  }
});

app.get('/login', (req, res) => res.render('login', { error: null }));

app.post('/login', (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.render('login', { error: 'Неверный email или пароль' });
  }
  req.session.userId = user.id;
  res.redirect('/');
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

// ===== ПЕРЕКЛЮЧЕНИЕ ТЕМЫ =====
app.post('/theme', (req, res) => {
  const newTheme = req.cookies.theme === 'dark' ? 'light' : 'dark';
  res.cookie('theme', newTheme, { maxAge: 365*24*60*60*1000 });
  res.redirect(req.get('referer') || '/');
});

// ===== ВКЛАДКА «СЕГОДНЯ» (главная) =====
app.get('/', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const todayStart = new Date(); todayStart.setHours(0,0,0,0);
  const todayEnd = new Date(); todayEnd.setHours(23,59,59,999);
  const now = new Date().toISOString();

  const todayTasks = db.prepare(`
    SELECT tasks.*, categories.name AS category_name, categories.color AS category_color
    FROM tasks LEFT JOIN categories ON tasks.category_id = categories.id
    WHERE tasks.user_id = ? AND tasks.deadline BETWEEN ? AND ?
    ORDER BY CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, deadline ASC
  `).all(userId, todayStart.toISOString(), todayEnd.toISOString());

  const overdueTasks = db.prepare(`
    SELECT tasks.*, categories.name AS category_name, categories.color AS category_color
    FROM tasks LEFT JOIN categories ON tasks.category_id = categories.id
    WHERE tasks.user_id = ? AND tasks.status = 'todo' AND tasks.deadline IS NOT NULL AND tasks.deadline < ?
    ORDER BY tasks.deadline ASC
  `).all(userId, now);

  const todayTasksWithProgress = attachSubtaskProgress(todayTasks);
  const overdueTasksWithProgress = attachSubtaskProgress(overdueTasks);

  res.render('today', {
    user: getUser(userId),
    categories: getCategories(userId),
    stats: getStats(userId),
    todayTasks: todayTasksWithProgress,
    overdueTasks: overdueTasksWithProgress,
    query: req.query,
    activeTab: 'today'
  });
});

// ===== ВКЛАДКА «КАЛЕНДАРЬ» =====
app.get('/calendar', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const now = new Date();

  let year = parseInt(req.query.year);
  let month = parseInt(req.query.month);
  if (isNaN(year) || year < 1970 || year > 9999) year = now.getFullYear();
  if (isNaN(month) || month < 0 || month > 11) month = now.getMonth();

  const monthStart = new Date(year, month, 1, 0, 0, 0);
  const monthEnd = new Date(year, month + 1, 0, 23, 59, 59);

  const tasks = db.prepare(`
    SELECT tasks.*, categories.name AS category_name, categories.color AS category_color
    FROM tasks LEFT JOIN categories ON tasks.category_id = categories.id
    WHERE tasks.user_id = ? AND tasks.deadline BETWEEN ? AND ?
    ORDER BY tasks.deadline ASC
  `).all(userId, monthStart.toISOString(), monthEnd.toISOString());

  const tasksByDate = {};
  tasks.forEach(t => {
    const d = new Date(t.deadline);
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    if (!tasksByDate[key]) tasksByDate[key] = [];
    tasksByDate[key].push(t);
  });

  res.render('calendar', {
    user: getUser(userId),
    categories: getCategories(userId),
    stats: getStats(userId),
    year, month, tasksByDate,
    activeTab: 'calendar'
  });
});

// ===== ВКЛАДКА «ВСЕ ЗАДАЧИ» =====
app.get('/all', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const filter = req.query.filter || 'all';
  const search = req.query.search || '';

  let query = `
    SELECT tasks.*, categories.name AS category_name, categories.color AS category_color
    FROM tasks LEFT JOIN categories ON tasks.category_id = categories.id
    WHERE tasks.user_id = ?
  `;
  const params = [userId];

  if (filter === 'todo') query += ` AND tasks.status = 'todo'`;
  if (filter === 'done') query += ` AND tasks.status = 'done'`;
  if (search) {
    query += ` AND (tasks.title LIKE ? OR tasks.description LIKE ?)`;
    params.push(`%${search}%`, `%${search}%`);
  }
  query += ` ORDER BY CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, deadline ASC`;

  const tasks = db.prepare(query).all(...params);
  const tasksWithProgress = attachSubtaskProgress(tasks);

  res.render('all', {
    user: getUser(userId),
    categories: getCategories(userId),
    stats: getStats(userId),
    tasks: tasksWithProgress, filter, search,
    activeTab: 'all'
  });
});

// ===== ВКЛАДКА «СВОДКА» =====
app.get('/summary', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const now = new Date();

  let year = parseInt(req.query.year);
  let month = parseInt(req.query.month);
  if (isNaN(year) || year < 1970 || year > 9999) year = now.getFullYear();
  if (isNaN(month) || month < 0 || month > 11) month = now.getMonth();

  const monthStart = new Date(year, month, 1, 0, 0, 0);
  const monthEnd = new Date(year, month + 1, 0, 23, 59, 59);

  const allTasks = db.prepare(`
    SELECT tasks.*, categories.name AS category_name, categories.color AS category_color
    FROM tasks LEFT JOIN categories ON tasks.category_id = categories.id
    WHERE tasks.user_id = ? AND tasks.created_at BETWEEN ? AND ?
  `).all(userId, monthStart.toISOString(), monthEnd.toISOString());

  const total = allTasks.length;
  const done = allTasks.filter(t => t.status === 'done').length;
  const todo = total - done;
  const completionRate = total ? Math.round((done / total) * 100) : 0;

  const byCategory = {};
  allTasks.forEach(t => {
    const key = t.category_name || 'Без категории';
    if (!byCategory[key]) byCategory[key] = { total: 0, done: 0, color: t.category_color || '#94a3b8' };
    byCategory[key].total++;
    if (t.status === 'done') byCategory[key].done++;
  });

  const byPriority = {
    high: allTasks.filter(t => t.priority === 'high').length,
    medium: allTasks.filter(t => t.priority === 'medium').length,
    low: allTasks.filter(t => t.priority === 'low').length
  };


// Динамика по дням месяца: сколько задач создано и сколько выполнено в каждый день
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const dailyCreated = new Array(daysInMonth).fill(0);
  const dailyDone = new Array(daysInMonth).fill(0);

  allTasks.forEach(t => {
    const created = new Date(t.created_at);
    if (created.getFullYear() === year && created.getMonth() === month) {
      const day = created.getDate() - 1;
      dailyCreated[day]++;
      if (t.status === 'done') dailyDone[day]++;
    }
  });


  res.render('summary', {
    user: getUser(userId),
    categories: getCategories(userId),
    stats: getStats(userId),
    year, month, total, done, todo, completionRate, byCategory, byPriority,
    daysInMonth, dailyCreated, dailyDone,
    activeTab: 'summary'
  });
});

// ===== СТРАНИЦА РЕДАКТИРОВАНИЯ =====
app.get('/tasks/:id/edit', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const task = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!task) return res.redirect('/');

  const subtasks = db.prepare('SELECT * FROM subtasks WHERE task_id = ? ORDER BY created_at ASC').all(task.id);

  res.render('edit', {
    user: getUser(userId),
    categories: getCategories(userId),
    stats: getStats(userId),
    task,
    subtasks,
    activeTab: ''
  });
});

app.post('/tasks/:id/edit', requireAuth, (req, res) => {
  const { title, description, deadline, priority, category_id, redirect_to } = req.body;
  db.prepare(`
    UPDATE tasks SET title = ?, description = ?, deadline = ?, priority = ?, category_id = ?
    WHERE id = ? AND user_id = ?
  `).run(
    title, description || '', deadline || null, priority || 'medium',
    category_id || null, req.params.id, req.session.userId
  );
  res.redirect(redirect_to || '/');
});


// ===== CRUD ЗАДАЧ =====
app.post('/tasks', requireAuth, (req, res) => {
  const { title, description, deadline, priority, category_id, redirect_to } = req.body;

  // Проверка: задача должна иметь название и дедлайн
  if (!title || !title.trim() || !deadline) {
    return res.redirect((redirect_to || '/') + '?error=missing_fields');
  }

  const result = db.prepare(`
    INSERT INTO tasks (user_id, category_id, title, description, deadline, priority)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    req.session.userId, category_id || null, title,
    description || '', deadline || null, priority || 'medium'
  );

  // Сохраняем подзадачи, если они были добавлены в форме
  const newTaskId = result.lastInsertRowid;
  let subtasks = req.body['subtasks'];
  if (subtasks) {
    // Если подзадача одна, приходит строка; если несколько — массив. Приводим к массиву.
    if (!Array.isArray(subtasks)) subtasks = [subtasks];
    const insertSubtask = db.prepare('INSERT INTO subtasks (task_id, title) VALUES (?, ?)');
    subtasks.forEach(subtitle => {
      if (subtitle && subtitle.trim()) {
        insertSubtask.run(newTaskId, subtitle.trim());
      }
    });
  }

  res.redirect(redirect_to || '/');
});


app.post('/tasks/:id/toggle', requireAuth, (req, res) => {
  const task = db.prepare('SELECT status FROM tasks WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (task) {
    const newStatus = task.status === 'done' ? 'todo' : 'done';
    db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(newStatus, req.params.id);
  }
  res.redirect(req.get('referer') || '/');
});

app.post('/tasks/:id/delete', requireAuth, (req, res) => {
  db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  res.redirect(req.get('referer') || '/');
});


// ===== ПОДЗАДАЧИ =====
// Проверка, что задача принадлежит пользователю (защита)
function userOwnsTask(taskId, userId) {
  const task = db.prepare('SELECT id FROM tasks WHERE id = ? AND user_id = ?').get(taskId, userId);
  return !!task;
}

// Добавить подзадачу
app.post('/tasks/:taskId/subtasks', requireAuth, (req, res) => {
  const { taskId } = req.params;
  const { title } = req.body;
  if (userOwnsTask(taskId, req.session.userId) && title && title.trim()) {
    db.prepare('INSERT INTO subtasks (task_id, title) VALUES (?, ?)').run(taskId, title.trim());
  }
  res.redirect(req.get('referer') || '/');
});

// Переключить статус подзадачи (выполнена / не выполнена)
app.post('/subtasks/:id/toggle', requireAuth, (req, res) => {
  const subtask = db.prepare(`
    SELECT subtasks.* FROM subtasks
    JOIN tasks ON subtasks.task_id = tasks.id
    WHERE subtasks.id = ? AND tasks.user_id = ?
  `).get(req.params.id, req.session.userId);
  if (subtask) {
    const newValue = subtask.is_done ? 0 : 1;
    db.prepare('UPDATE subtasks SET is_done = ? WHERE id = ?').run(newValue, req.params.id);
  }
  res.redirect(req.get('referer') || '/');
});

// Удалить подзадачу
app.post('/subtasks/:id/delete', requireAuth, (req, res) => {
  db.prepare(`
    DELETE FROM subtasks
    WHERE id = ? AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)
  `).run(req.params.id, req.session.userId);
  res.redirect(req.get('referer') || '/');
});


// ===== CRUD КАТЕГОРИЙ =====
app.post('/categories', requireAuth, (req, res) => {
  const { name, color } = req.body;
  db.prepare('INSERT INTO categories (user_id, name, color) VALUES (?, ?, ?)')
    .run(req.session.userId, name, color || '#3498db');
  res.redirect(req.get('referer') || '/');
});

app.post('/categories/:id/delete', requireAuth, (req, res) => {
  db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  res.redirect(req.get('referer') || '/');
});

// ===== ЗАПУСК =====
app.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});