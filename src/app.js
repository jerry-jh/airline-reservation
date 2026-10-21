import express from 'express';
import session from 'express-session';
import morgan from 'morgan';
import hbs from 'hbs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import 'dotenv/config';

import authRouter from './routes/auth.js';
import userRouter from './routes/user.js';
import adminRouter from './routes/admin.js';
import { friendlyError } from './db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
const port = Number(process.env.PORT || 3000);

/* ---------- 뷰 ---------- */
app.set('views', path.join(root, 'views'));
app.set('view engine', 'hbs');
hbs.registerPartials(path.join(root, 'views', 'partials'));

const DAY_KO = { Mon: '월', Tue: '화', Wed: '수', Thu: '목', Fri: '금', Sat: '토', Sun: '일' };
hbs.registerHelper({
    eq: (a, b) => String(a) === String(b),
    gt: (a, b) => Number(a) > Number(b),
    lte: (a, b) => Number(a) <= Number(b),
    includes: (list, v) => Array.isArray(list) && list.includes(v),
    won: v => (v === null || v === undefined ? '-' : Math.floor(Number(v)).toLocaleString('ko-KR') + '원'),
    hm: t => (t ? String(t).slice(0, 5) : ''),
    dt: t => (t ? String(t).slice(0, 16) : ''),
    dtInput: t => (t ? String(t).slice(0, 16).replace(' ', 'T') : ''),
    dayKo: d => DAY_KO[d] || d,
    daysKo: s => (s || '').split(',').map(d => DAY_KO[d] || d).join(' '),
    pct: (a, b) => (Number(b) ? Math.round((Number(a) / Number(b)) * 100) : 0),
    weekday: date => {
        const d = new Date(String(date).slice(0, 10) + 'T00:00:00Z');
        return '일월화수목금토'[d.getUTCDay()];
    },
    json: v => JSON.stringify(v),
});

/* ---------- 미들웨어 ---------- */
app.use(morgan('dev'));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(root, 'public')));
app.use(session({
    secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 60 * 60 * 1000, httpOnly: true, sameSite: 'lax' },
}));

// 플래시 메시지 (원본: 쿼리스트링에 오류 문구를 실어 보냄 → 새로고침해도 남고 URL이 지저분함)
app.use((req, res, next) => {
    req.flash = (type, text) => { req.session.flash = { type, text }; };
    res.locals.flash = req.session.flash;
    delete req.session.flash;
    res.locals.user = req.session.user || null;
    res.locals.path = req.path;
    next();
});

/* ---------- 라우트 ---------- */
app.get('/', (req, res) => {
    const u = req.session.user;
    res.redirect(u?.isAdmin ? '/admin' : '/search');
});
app.use('/', authRouter);
app.use('/', userRouter);
app.use('/admin', (req, res, next) => {
    if (req.session.user?.isAdmin) return next();
    req.flash('error', '관리자 계정으로 로그인하세요.');
    res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
}, adminRouter);

app.use((req, res) => res.status(404).render('error', { title: '페이지 없음', message: '요청한 페이지를 찾을 수 없습니다.' }));
app.use((err, req, res, _next) => {
    console.error(err);
    res.status(err.status || 500).render('error', { title: '오류', message: friendlyError(err) });
});

app.listen(port, () => console.log(`AIRLINE v2 → http://localhost:${port}`));
