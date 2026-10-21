/**
 * 예약/취소 트랜잭션 검증 스크립트
 *   npm run test:concurrency
 *
 * 2026-11-28 운항분(CZ999 1석, LJ123 180석, OZ201 2구간 150석)만 초기화해서 사용하므로
 * 여러 번 실행해도 된다.
 * 핵심 불변식: 모든 운항에 대해  항공기 좌석 수 - 잔여 좌석 = 실제 예약 행 수
 */
import { pool, query } from '../src/db.js';
import { createBooking, cancelBooking } from '../src/services/booking.js';

const DATE = '2026-11-28';
let failed = 0;
const check = (ok, label, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`);
    if (!ok) failed++;
};

async function reset() {
    await query('DELETE FROM SEAT_RESERVATION WHERE Date = ?', [DATE]);
    await query(`UPDATE LEG_INSTANCE LI JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
                 SET LI.Number_of_available_seats = A.Total_number_of_seats WHERE LI.Date = ?`, [DATE]);
}

async function seats(flight, leg = 1) {
    const [r] = await query(
        'SELECT Number_of_available_seats s FROM LEG_INSTANCE WHERE Flight_number=? AND Leg_number=? AND Date=?',
        [flight, leg, DATE]);
    return r.s;
}

async function invariantBroken() {
    return query(`
        SELECT LI.Flight_number, LI.Leg_number, A.Total_number_of_seats - LI.Number_of_available_seats AS by_counter,
               (SELECT COUNT(*) FROM SEAT_RESERVATION SR WHERE SR.Flight_number = LI.Flight_number
                  AND SR.Leg_number = LI.Leg_number AND SR.Date = LI.Date) AS by_rows
        FROM LEG_INSTANCE LI JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
        HAVING by_counter <> by_rows`);
}

const book = (flight, seat, i, legs = [1, 1]) => createBooking({
    flight, fromLeg: legs[0], toLeg: legs[1], date: DATE, seat, fareCode: null,
    name: `승객${i}`, phone: `010-0000-${String(i).padStart(4, '0')}`, userId: 'testuser',
});
const settle = ps => Promise.allSettled(ps).then(rs => ({
    ok: rs.filter(r => r.status === 'fulfilled'),
    fail: rs.filter(r => r.status === 'rejected'),
}));

await reset();

// 1. 잔여 1석에 동시 10건
{
    const r = await settle(Array.from({ length: 10 }, (_, i) => book('CZ999', '1A', i)));
    const s = await seats('CZ999');
    check(r.ok.length === 1 && s === 0, '잔여 1석 항공편에 동시 예약 10건 → 정확히 1건 성공',
        `성공 ${r.ok.length}건, 잔여 ${s}석, 실패 사유: ${[...new Set(r.fail.map(f => f.reason.message))].join(' / ')}`);
}

// 2. 매진 후 추가 예약
{
    const r = await settle([book('CZ999', '1A', 99)]);
    check(r.fail.length === 1 && (await seats('CZ999')) === 0, '매진된 항공편 예약 거부', r.fail[0]?.reason.message);
}

// 3. 서로 다른 좌석 50건 동시 예약 (180석)
{
    const seatsList = Array.from({ length: 50 }, (_, i) => `${Math.floor(i / 6) + 1}${'ABCDEF'[i % 6]}`);
    const r = await settle(seatsList.map((s, i) => book('LJ123', s, i)));
    const s = await seats('LJ123');
    check(r.ok.length === 50 && s === 130, '서로 다른 좌석 50건 동시 예약 → 50건 성공, 잔여 130석',
        `성공 ${r.ok.length}건, 잔여 ${s}석`);
}

// 4. 같은 좌석 20건 동시 예약
{
    const before = await seats('LJ123');
    const r = await settle(Array.from({ length: 20 }, (_, i) => book('LJ123', '20C', 100 + i)));
    const after = await seats('LJ123');
    check(r.ok.length === 1 && before - after === 1, '같은 좌석(20C) 동시 예약 20건 → 1건만 성공',
        `성공 ${r.ok.length}건, 좌석 ${before}→${after}`);
}

// 5. 경유편(2구간) 동시 예약: 일부 좌석이 겹치도록
{
    const picks = Array.from({ length: 30 }, (_, i) => `${(i % 10) + 1}A`); // 10개 좌석에 30건
    const r = await settle(picks.map((s, i) => book('OZ201', s, 200 + i, [1, 2])));
    const s1 = await seats('OZ201', 1), s2 = await seats('OZ201', 2);
    check(r.ok.length === 10 && s1 === 140 && s2 === 140,
        '경유편 2구간 묶음 예약 30건(좌석 10개) → 10건 성공, 두 구간 모두 140석',
        `성공 ${r.ok.length}건, 1구간 ${s1}석 / 2구간 ${s2}석`);
}

// 6. 없는 예약 취소
{
    const before = await seats('LJ123');
    const r = await settle([cancelBooking('BKNOPE00', { userId: 'testuser' })]);
    check(r.fail.length === 1 && (await seats('LJ123')) === before, '존재하지 않는 예약 취소 → 거부, 좌석 수 변화 없음',
        r.fail[0]?.reason.message);
}

// 7. 남의 예약 취소
{
    const [bk] = await query('SELECT Booking_code FROM SEAT_RESERVATION WHERE Flight_number=? AND Date=? LIMIT 1', ['LJ123', DATE]);
    const r = await settle([cancelBooking(bk.Booking_code, { userId: 'someone_else', name: '아무개', phone: '010-9' })]);
    check(r.fail.length === 1, '다른 사람 예약 취소 → 거부', r.fail[0]?.reason.message);
}

// 8. 같은 예약을 동시에 5번 취소
{
    const [bk] = await query('SELECT Booking_code FROM SEAT_RESERVATION WHERE Flight_number=? AND Date=? LIMIT 1', ['OZ201', DATE]);
    const b1 = await seats('OZ201', 1);
    const r = await settle(Array.from({ length: 5 }, () => cancelBooking(bk.Booking_code, { userId: 'testuser' })));
    const a1 = await seats('OZ201', 1), a2 = await seats('OZ201', 2);
    check(r.ok.length === 1 && a1 === b1 + 1 && a2 === a1, '같은 경유편 예약 동시 취소 5번 → 1번만 처리, 두 구간 +1석',
        `성공 ${r.ok.length}건, 1구간 ${b1}→${a1}, 2구간 ${a2}`);
}

// 9. 예약/취소 혼합 부하 후 불변식
{
    const codes = await query('SELECT DISTINCT Booking_code FROM SEAT_RESERVATION WHERE Flight_number=? AND Date=? LIMIT 20', ['LJ123', DATE]);
    const ops = [];
    for (let i = 0; i < 60; i++) ops.push(book('LJ123', `${(i % 15) + 9}${'ABCDEF'[i % 6]}`, 300 + i));
    for (const c of codes) ops.push(cancelBooking(c.Booking_code, { userId: 'testuser' }));
    await settle(ops);
    const broken = await invariantBroken();
    check(broken.length === 0, '예약 60건 + 취소 20건 동시 실행 후  좌석 수 = 예약 행 수 (모든 운항)',
        broken.length ? JSON.stringify(broken) : '');
}

await reset();
console.log(`\n${failed === 0 ? '모든 테스트 통과' : failed + '개 실패'}`);
await pool.end();
process.exit(failed ? 1 : 0);
