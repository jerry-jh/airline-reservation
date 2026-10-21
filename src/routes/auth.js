import express from 'express';
import * as auth from '../services/auth.js';
import { friendlyError } from '../db.js';
import { page } from './util.js';

const router = express.Router();
const safeNext = n => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : null);

router.get('/login', page((req, res) => {
    if (req.session.user) return res.redirect('/');
    res.render('login', { title: '로그인', next: safeNext(req.query.next) });
}));

router.post('/login', async (req, res) => {
    try {
        const user = await auth.login(req.body.userId, req.body.password);
        req.session.regenerate(err => {
            if (err) throw err;
            req.session.user = user;
            res.redirect(safeNext(req.body.next) || (user.isAdmin ? '/admin' : '/search'));
        });
    } catch (err) {
        req.flash('error', friendlyError(err));
        req.session.formData = { userId: req.body.userId };
        res.redirect('/login' + (safeNext(req.body.next) ? `?next=${encodeURIComponent(req.body.next)}` : ''));
    }
});

router.get('/signup', page((req, res) => res.render('signup', { title: '회원가입' })));

router.post('/signup', async (req, res) => {
    try {
        const user = await auth.signup(req.body);
        req.session.regenerate(() => {
            req.session.user = user;
            req.flash('success', `${user.name}님, 가입을 환영합니다.`);
            res.redirect('/search');
        });
    } catch (err) {
        req.flash('error', friendlyError(err));
        req.session.formData = { ...req.body, password: '' };
        res.redirect('/signup');
    }
});

router.post('/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/login'));
});

export default router;
