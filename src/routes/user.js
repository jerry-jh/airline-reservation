import express from 'express';
import * as booking from '../services/booking.js';
import { listAirports } from '../services/admin.js';
import { friendlyError } from '../db.js';
import { action, page } from './util.js';

const router = express.Router();

const requireLogin = (req, res, next) => {
    if (req.session.user) return next();
    req.flash('error', '예약하려면 로그인하세요.');
    res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
};

/* 항공편 검색 (로그인 없이 가능) */
router.get('/search', page(async (req, res) => {
    const airports = await listAirports();
    const { dep, arr, date } = req.query;
    let results = null, error = null;
    if (dep && arr && date) {
        if (dep === arr) error = '출발 공항과 도착 공항을 다르게 선택하세요.';
        else results = await booking.searchItineraries(dep, arr, date);
    }
    res.render('search', {
        title: '항공편 검색', airports, results, error, searched: results !== null,
        q: { dep: dep || 'ICN', arr: arr || 'PUS', date: date || '2026-11-21' },
    });
}));

/* 예약 화면: 구간 요약 + 운임 선택 + 좌석 선택 */
router.get('/book', requireLogin, page(async (req, res) => {
    const { flight, from, to, date } = req.query;
    let it;
    try {
        it = await booking.getItinerary(flight, Number(from), Number(to), date);
    } catch (err) {
        req.flash('error', friendlyError(err));
        return res.redirect('/search');
    }
    res.render('book', {
        title: '좌석 선택',
        it,
        passenger: { name: res.locals.form.name ?? req.session.user.name,
                     phone: res.locals.form.phone ?? req.session.user.phone ?? '' },
    });
}));

router.post('/book', requireLogin, async (req, res) => {
    const b = req.body;
    const back = `/book?flight=${encodeURIComponent(b.flight)}&from=${b.from}&to=${b.to}&date=${b.date}`;
    try {
        const code = await booking.createBooking({
            flight: b.flight, fromLeg: Number(b.from), toLeg: Number(b.to), date: b.date,
            seat: b.seat, fareCode: b.fare, name: b.name, phone: b.phone,
            userId: req.session.user.id,
        });
        req.flash('success', '예약이 완료되었습니다.');
        res.redirect(`/bookings/${code}`);
    } catch (err) {
        req.flash('error', friendlyError(err));
        req.session.formData = b;
        res.redirect(back);
    }
});

/* 내 예약 + 이름/연락처로 조회 */
router.get('/bookings', requireLogin, page(async (req, res) => {
    const mine = await booking.bookingsByUser(req.session.user.id);
    const { name, phone } = req.query;
    const found = name && phone ? await booking.bookingsByContact(name, phone) : null;
    res.render('bookings', { title: '예약 조회', mine, found, q: { name, phone } });
}));

router.get('/bookings/:code', requireLogin, page(async (req, res) => {
    const b = await booking.bookingByCode(req.params.code);
    const u = req.session.user;
    // 본인 예약이 아니면 상세(탑승권)를 보여주지 않음
    if (!b || (b.userId !== u.id && !u.isAdmin)) {
        req.flash('error', '예약을 찾을 수 없습니다.');
        return res.redirect('/bookings');
    }
    res.render('ticket', { title: `예약 ${b.code}`, b });
}));

router.post('/bookings/:code/cancel', requireLogin, action(async (req) => {
    const n = await booking.cancelBooking(req.params.code, {
        userId: req.session.user.id, name: req.body.name, phone: req.body.phone,
    });
    return `예약 ${req.params.code}을(를) 취소했습니다. (${n}개 구간 좌석 반환)`;
}, req => req.body.back?.startsWith('/bookings') ? req.body.back : '/bookings'));

export default router;
