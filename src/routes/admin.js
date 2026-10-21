import express from 'express';
import * as A from '../services/admin.js';
import { action, page } from './util.js';

const router = express.Router();

router.get('/', page(async (req, res) => {
    const d = await A.dashboard();
    res.render('admin/dashboard', { title: '운영 현황', ...d });
}));

/* 공항 */
router.get('/airports', page(async (req, res) => {
    const airports = await A.listAirports();
    const edit = airports.find(a => a.Airport_code === req.query.edit) || null;
    res.render('admin/airports', { title: '공항', airports, edit });
}));
router.post('/airports', action(async req => {
    const done = await A.saveAirport(req.body);
    return `공항 ${req.body.code.toUpperCase()}을(를) ${done}했습니다.`;
}, '/admin/airports'));
router.post('/airports/:code/delete', action(async req => {
    await A.deleteAirport(req.params.code);
    return `공항 ${req.params.code}을(를) 삭제했습니다.`;
}, '/admin/airports'));

/* 기종 & 항공기 */
router.get('/airplanes', page(async (req, res) => {
    const [types, airplanes, airports] = await Promise.all([A.listTypes(), A.listAirplanes(), A.listAirports()]);
    res.render('admin/airplanes', {
        title: '기종 · 항공기', types, airplanes, airports,
        editType: types.find(t => t.Airplane_type_name === req.query.type) || null,
        editPlane: airplanes.find(p => String(p.Airplane_id) === req.query.plane) || null,
    });
}));
router.post('/types', action(async req => {
    const done = await A.saveType(req.body);
    return `기종 ${req.body.name}을(를) ${done}했습니다.`;
}, '/admin/airplanes'));
router.post('/types/:name/delete', action(async req => {
    await A.deleteType(req.params.name);
    return `기종 ${req.params.name}을(를) 삭제했습니다.`;
}, '/admin/airplanes'));
router.post('/airplanes', action(async req => {
    const done = await A.saveAirplane(req.body);
    return `항공기 ${req.body.id}을(를) ${done}했습니다.`;
}, '/admin/airplanes'));
router.post('/airplanes/:id/delete', action(async req => {
    await A.deleteAirplane(req.params.id);
    return `항공기 ${req.params.id}을(를) 삭제했습니다.`;
}, '/admin/airplanes'));

/* 항공편 · 구간 · 운임 */
router.get('/flights', page(async (req, res) => {
    const [flights, airports] = await Promise.all([A.listFlights(), A.listAirports()]);
    const editFlight = flights.find(f => f.Flight_number === req.query.flight) || null;
    let editLeg = null, editFare = null;
    if (req.query.leg) {
        const [f, l] = req.query.leg.split(':');
        editLeg = flights.find(x => x.Flight_number === f)?.legs.find(x => String(x.Leg_number) === l) || null;
    }
    if (req.query.fare) {
        const [f, c] = req.query.fare.split(':');
        editFare = flights.find(x => x.Flight_number === f)?.fares.find(x => x.Fare_code === c) || null;
    }
    res.render('admin/flights', {
        title: '항공편', flights, airports, weekdays: A.WEEKDAYS, editFlight, editLeg, editFare,
    });
}));
router.post('/flights', action(async req => {
    const done = await A.saveFlight(req.body);
    return `항공편 ${req.body.number.toUpperCase()}을(를) ${done}했습니다.`;
}, '/admin/flights'));
router.post('/flights/:no/delete', action(async req => {
    await A.deleteFlight(req.params.no);
    return `항공편 ${req.params.no}을(를) 삭제했습니다.`;
}, '/admin/flights'));
router.post('/legs', action(async req => {
    const done = await A.saveLeg(req.body);
    return `${req.body.flight} ${req.body.leg}구간을 ${done}했습니다.`;
}, '/admin/flights'));
router.post('/legs/:no/:leg/delete', action(async req => {
    await A.deleteLeg(req.params.no, req.params.leg);
    return `${req.params.no} ${req.params.leg}구간을 삭제했습니다.`;
}, '/admin/flights'));
router.post('/fares', action(async req => {
    const done = await A.saveFare(req.body);
    return `${req.body.flight} 운임 ${req.body.code.toUpperCase()}을(를) ${done}했습니다.`;
}, '/admin/flights'));
router.post('/fares/:no/:code/delete', action(async req => {
    await A.deleteFare(req.params.no, req.params.code);
    return `${req.params.no} 운임 ${req.params.code}을(를) 삭제했습니다.`;
}, '/admin/flights'));

/* 운항 일정 (LEG_INSTANCE) */
router.get('/schedules', page(async (req, res) => {
    const [schedules, flights, airports, airplanes] = await Promise.all([
        A.listSchedules(), A.listFlights(), A.listAirports(), A.listAirplanes()]);
    res.render('admin/schedules', {
        title: '운항 일정', schedules, flights, airports, airplanes,
        legsJson: flights.flatMap(f => f.legs),
    });
}));
router.post('/schedules', action(async req => {
    const legCreated = await A.createSchedule(req.body);
    const b = req.body;
    return `${b.flight.toUpperCase()} ${b.leg}구간 ${b.date} 운항을 등록했습니다.`
        + (legCreated ? ' (새 구간도 함께 등록됨)' : '');
}, '/admin/schedules'));

const schedUrl = req => `/admin/schedules/${req.params.no}/${req.params.leg}/${req.params.date}`;
router.get('/schedules/:no/:leg/:date', page(async (req, res) => {
    const [d, airplanes] = await Promise.all([
        A.scheduleDetail(req.params.no, req.params.leg, req.params.date), A.listAirplanes()]);
    res.render('admin/schedule', { title: `${d.li.Flight_number} ${d.li.Leg_number}구간 · ${d.li.Date}`, ...d, airplanes });
}));
router.post('/schedules/:no/:leg/:date', action(async req => {
    await A.updateSchedule({ ...req.body, flight: req.params.no, leg: req.params.leg, date: req.params.date });
    return '운항 정보를 수정했습니다.';
}, schedUrl));
router.post('/schedules/:no/:leg/:date/delete', action(async req => {
    await A.deleteSchedule(req.params.no, req.params.leg, req.params.date);
    return `${req.params.no} ${req.params.leg}구간 ${req.params.date} 운항을 삭제했습니다.`;
}, '/admin/schedules'));

export default router;
