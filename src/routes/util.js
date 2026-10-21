import { friendlyError } from '../db.js';

/** POST 처리 공통: 성공/실패를 플래시 메시지로 남기고 redirect (PRG 패턴) */
export const action = (fn, back) => async (req, res) => {
    const to = typeof back === 'function' ? back(req) : back;
    try {
        const msg = await fn(req, res);
        if (res.headersSent) return;
        if (msg) req.flash('success', msg);
        res.redirect(to);
    } catch (err) {
        req.flash('error', friendlyError(err));
        // 폼 입력값을 유지해 다시 입력하지 않도록
        req.session.formData = req.body;
        res.redirect(to);
    }
};

/** GET 처리 공통: 비동기 오류를 에러 핸들러로 */
export const page = fn => (req, res, next) => {
    const form = req.session.formData;
    delete req.session.formData;
    res.locals.form = form || {};
    Promise.resolve(fn(req, res)).catch(next);
};
