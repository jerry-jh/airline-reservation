import crypto from 'node:crypto';
import { query, withTransaction, expectAffected, AppError } from '../db.js';

export const SEATS_PER_ROW = 6;            // A ~ F
const SEAT_LETTERS = 'ABCDEF';

/** "12C" → 67 (1부터 시작하는 좌석 순번). 형식이 틀리면 null */
export function seatIndex(seat) {
    const m = /^([1-9][0-9]{0,2})([A-F])$/.exec(seat || '');
    if (!m) return null;
    return (Number(m[1]) - 1) * SEATS_PER_ROW + SEAT_LETTERS.indexOf(m[2]) + 1;
}

/** 좌석 수 → 좌석 배치 [[{label, exists}...], ...] */
export function seatRows(totalSeats) {
    const rows = [];
    const rowCount = Math.ceil(totalSeats / SEATS_PER_ROW);
    for (let r = 1; r <= rowCount; r++) {
        rows.push({
            row: r,
            seats: [...SEAT_LETTERS].map((l, i) => ({
                label: `${r}${l}`,
                exists: (r - 1) * SEATS_PER_ROW + i + 1 <= totalSeats,
            })),
        });
    }
    return rows;
}

function newBookingCode() {
    // 혼동되는 문자(0/O, 1/I) 제외
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(6);
    return 'BK' + [...bytes].map(b => chars[b % chars.length]).join('');
}

/* =====================================================================
 * 검색
 * =====================================================================
 * 같은 편명 안에서 출발 공항에서 시작하는 구간(s) ~ 도착 공항에서 끝나는 구간(e)을
 * 찾아 그 사이의 모든 구간이 해당 날짜에 운항(LEG_INSTANCE 존재)하는 경우만 반환.
 * → 직항(s = e)과 같은 편명의 경유편(OZ201: ICN→PUS→GMP)을 모두 검색한다.
 * 매진된 편도 숨기지 않고 '매진'으로 보여준다.
 */
export async function searchItineraries(dep, arr, date) {
    return query(`
        SELECT
            s.Flight_number,
            F.Airline,
            s.Leg_number AS From_leg,
            e.Leg_number AS To_leg,
            s.Scheduled_departure_time AS Dep_time,
            e.Scheduled_arrival_time   AS Arr_time,
            GROUP_CONCAT(m.Departure_airport_code ORDER BY m.Leg_number SEPARATOR ' → ') AS Route_head,
            COUNT(LI.Leg_number) AS Legs_operating,
            MIN(LI.Number_of_available_seats) AS Available_seats,
            (SELECT MIN(FA.Amount) FROM FARE FA WHERE FA.Flight_number = s.Flight_number) AS Min_fare
        FROM FLIGHT_LEG s
        JOIN FLIGHT_LEG e
          ON e.Flight_number = s.Flight_number AND e.Leg_number >= s.Leg_number
        JOIN FLIGHT F ON F.Flight_number = s.Flight_number
        JOIN FLIGHT_LEG m
          ON m.Flight_number = s.Flight_number AND m.Leg_number BETWEEN s.Leg_number AND e.Leg_number
        LEFT JOIN LEG_INSTANCE LI
          ON LI.Flight_number = m.Flight_number AND LI.Leg_number = m.Leg_number AND LI.Date = ?
        WHERE s.Departure_airport_code = ? AND e.Arrival_airport_code = ?
        GROUP BY s.Flight_number, F.Airline, s.Leg_number, e.Leg_number,
                 s.Scheduled_departure_time, e.Scheduled_arrival_time
        HAVING Legs_operating = To_leg - From_leg + 1
        ORDER BY Dep_time`, [date, dep, arr]);
}

/** 예약 화면에 필요한 정보: 구간 목록, 운임, 좌석 배치, 이미 예약된 좌석 */
export async function getItinerary(flight, fromLeg, toLeg, date) {
    const legs = await query(`
        SELECT * FROM Leg_Status_View
        WHERE Flight_number = ? AND Leg_number BETWEEN ? AND ? AND Date = ?
        ORDER BY Leg_number`, [flight, fromLeg, toLeg, date]);
    if (legs.length === 0 || legs.length !== toLeg - fromLeg + 1) {
        throw new AppError('해당 날짜에 운항하지 않는 항공편입니다.', 404);
    }
    const fares = await query(
        'SELECT Fare_code, Amount, Restrictions FROM FARE WHERE Flight_number = ? ORDER BY Amount',
        [flight]);
    const taken = await query(`
        SELECT DISTINCT Seat_number FROM SEAT_RESERVATION
        WHERE Flight_number = ? AND Leg_number BETWEEN ? AND ? AND Date = ?`,
        [flight, fromLeg, toLeg, date]);
    // 여러 구간을 같은 좌석으로 예약하므로 가장 작은 항공기 기준으로 배치
    const capacity = Math.min(...legs.map(l => l.Total_Seats));
    const takenSet = new Set(taken.map(t => t.Seat_number));
    const rows = seatRows(capacity).map(r => ({
        ...r,
        seats: r.seats.map(s => ({ ...s, taken: takenSet.has(s.label) })),
    }));
    return {
        flight, fromLeg, toLeg, date,
        airline: legs[0].Airline,
        legs, fares, rows, capacity,
        availableSeats: Math.min(...legs.map(l => l.Available_Seats)),
    };
}

/* =====================================================================
 * 예약 트랜잭션
 * =====================================================================
 * 1) 예약할 모든 LEG_INSTANCE 행을 구간 번호 순서로 SELECT ... FOR UPDATE (배타 락)
 *    - 같은 운항편을 예약하려는 다른 트랜잭션은 여기서 대기 → 직렬화
 *    - 항상 같은 순서로 락을 잡으므로 경유편끼리 교차 데드락이 생기지 않음
 * 2) 잠근 상태에서 잔여 좌석 > 0, 좌석 번호가 항공기 범위 안인지 검사
 * 3) SEAT_RESERVATION INSERT (PK 중복 = 이미 팔린 좌석)
 * 4) 잔여 좌석 -1, 영향 행 수가 1이 아니면 예외 → 전체 롤백
 *
 * 원본: INSERT → UPDATE(… AND seats > 0) 를 실행만 하고 결과를 확인하지 않아,
 *       좌석이 0이어도 UPDATE 0행으로 '성공' 커밋되는 초과 예약이 발생했다.
 *       또한 자식(INSERT)을 먼저 쓰고 부모(UPDATE)를 나중에 잠가서
 *       동시 요청 시 데드락이 빈번했다.
 */
export async function createBooking({ flight, fromLeg, toLeg, date, seat, fareCode, name, phone, userId }) {
    const idx = seatIndex(seat);
    if (!idx) throw new AppError('좌석 번호 형식이 올바르지 않습니다. (예: 12C)');
    if (!name?.trim() || !phone?.trim()) throw new AppError('탑승객 이름과 연락처를 입력하세요.');
    if (fromLeg > toLeg) throw new AppError('구간 정보가 올바르지 않습니다.');

    return withTransaction(async (conn) => {
        const code = newBookingCode();

        // 1) 운항편 잠금 (구간 오름차순)
        const [locked] = await conn.execute(`
            SELECT LI.Leg_number, LI.Number_of_available_seats, A.Total_number_of_seats
            FROM LEG_INSTANCE LI JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
            WHERE LI.Flight_number = ? AND LI.Leg_number BETWEEN ? AND ? AND LI.Date = ?
            ORDER BY LI.Leg_number
            FOR UPDATE`, [flight, fromLeg, toLeg, date]);

        if (locked.length !== toLeg - fromLeg + 1) {
            throw new AppError('해당 날짜에 운항하지 않는 구간이 포함되어 있습니다.', 404);
        }
        // 2) 잠근 상태에서 검증
        for (const leg of locked) {
            if (leg.Number_of_available_seats <= 0) {
                throw new AppError(`${flight} ${leg.Leg_number}구간이 매진되었습니다.`, 409);
            }
            if (idx > leg.Total_number_of_seats) {
                throw new AppError(`${seat} 좌석은 이 항공기에 없습니다.`);
            }
        }
        if (fareCode) {
            const [f] = await conn.execute(
                'SELECT 1 FROM FARE WHERE Flight_number = ? AND Fare_code = ?', [flight, fareCode]);
            if (f.length === 0) throw new AppError('선택한 운임이 존재하지 않습니다.');
        }

        for (const leg of locked) {
            // 3) 좌석 예약
            try {
                await conn.execute(`
                    INSERT INTO SEAT_RESERVATION
                      (Flight_number, Leg_number, Date, Seat_number, Customer_name,
                       Customer_phone, Booking_code, Fare_code, User_id)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [flight, leg.Leg_number, date, seat, name.trim(), phone.trim(),
                     code, fareCode || null, userId || null]);
            } catch (e) {
                if (e.code === 'ER_DUP_ENTRY') {
                    throw new AppError(`${seat} 좌석은 방금 다른 승객이 예약했습니다. 다른 좌석을 선택하세요.`, 409);
                }
                throw e;
            }
            // 4) 잔여 좌석 감소 + 영향 행 수 검증
            const [upd] = await conn.execute(`
                UPDATE LEG_INSTANCE
                   SET Number_of_available_seats = Number_of_available_seats - 1
                 WHERE Flight_number = ? AND Leg_number = ? AND Date = ?
                   AND Number_of_available_seats > 0`, [flight, leg.Leg_number, date]);
            expectAffected(upd, 1, `${flight} ${leg.Leg_number}구간 좌석 수 갱신 실패 (매진)`);
        }
        return code;
    });
}

/* =====================================================================
 * 예약 조회
 * ===================================================================== */
function groupBookings(rows) {
    const map = new Map();
    for (const r of rows) {
        if (!map.has(r.Booking_code)) {
            map.set(r.Booking_code, {
                code: r.Booking_code, flight: r.Flight_number, airline: r.Airline,
                date: r.Date, seat: r.Seat_number, name: r.Customer_name, phone: r.Customer_phone,
                fareCode: r.Fare_code, fareAmount: r.Fare_amount, userId: r.User_id,
                reservedAt: r.Reserved_at, legs: [],
            });
        }
        map.get(r.Booking_code).legs.push(r);
    }
    return [...map.values()].map(b => ({
        ...b,
        from: b.legs[0].Departure_airport_code,
        to: b.legs[b.legs.length - 1].Arrival_airport_code,
        depTime: b.legs[0].Scheduled_departure_time,
        arrTime: b.legs[b.legs.length - 1].Scheduled_arrival_time,
        via: b.legs.slice(1).map(l => l.Departure_airport_code),
    }));
}

const DETAIL_ORDER = 'ORDER BY Date, Booking_code, Leg_number';

export async function bookingsByUser(userId) {
    return groupBookings(await query(
        `SELECT * FROM Reservation_Detail_View WHERE User_id = ? ${DETAIL_ORDER}`, [userId]));
}

export async function bookingsByContact(name, phone) {
    return groupBookings(await query(
        `SELECT * FROM Reservation_Detail_View
         WHERE Customer_phone = ? AND Customer_name = ? ${DETAIL_ORDER}`, [phone.trim(), name.trim()]));
}

export async function bookingByCode(code) {
    const list = groupBookings(await query(
        `SELECT * FROM Reservation_Detail_View WHERE Booking_code = ? ${DETAIL_ORDER}`, [code]));
    return list[0] || null;
}

/* =====================================================================
 * 예약 취소 트랜잭션
 * =====================================================================
 * 원본: PK만으로 DELETE 후 결과와 관계없이 좌석 +1
 *   → 없는 예약을 취소해도 좌석이 늘어나고, hidden 값만 바꾸면 남의 예약도 취소 가능
 * v2:
 *  - 소유자 확인: 로그인 계정(User_id) 또는 예약자 이름+연락처가 일치해야 함
 *  - 예약 시와 같은 순서(LEG_INSTANCE 먼저, 구간 오름차순)로 락 → 데드락 방지
 *  - DELETE 영향 행 수 = 구간 수 인지 확인
 *  - 좌석 +1 은 항공기 좌석 수를 넘지 않을 때만, 영향 행 수 검증
 */
export async function cancelBooking(code, { userId, name, phone }) {
    return withTransaction(async (conn) => {
        const [rows] = await conn.execute(
            `SELECT Flight_number, Leg_number, Date, User_id, Customer_name, Customer_phone
             FROM SEAT_RESERVATION WHERE Booking_code = ? ORDER BY Leg_number`, [code]);
        if (rows.length === 0) throw new AppError('예약을 찾을 수 없습니다. 이미 취소되었을 수 있습니다.', 404);

        const owner = rows[0];
        const ownsByAccount = userId && owner.User_id === userId;
        const ownsByContact = name && phone
            && owner.Customer_name === name.trim() && owner.Customer_phone === phone.trim();
        if (!ownsByAccount && !ownsByContact) {
            throw new AppError('본인 예약만 취소할 수 있습니다.', 403);
        }

        const { Flight_number: flight, Date: date } = owner;
        // 운항편 잠금 (예약과 같은 순서)
        await conn.execute(`
            SELECT Leg_number FROM LEG_INSTANCE
            WHERE Flight_number = ? AND Date = ? AND Leg_number IN (${rows.map(() => '?').join(',')})
            ORDER BY Leg_number FOR UPDATE`, [flight, date, ...rows.map(r => r.Leg_number)]);

        const [del] = await conn.execute(
            'DELETE FROM SEAT_RESERVATION WHERE Booking_code = ?', [code]);
        expectAffected(del, rows.length, '다른 요청에 의해 예약이 변경되었습니다. 다시 조회하세요.');

        for (const r of rows) {
            const [upd] = await conn.execute(`
                UPDATE LEG_INSTANCE LI JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
                   SET LI.Number_of_available_seats = LI.Number_of_available_seats + 1
                 WHERE LI.Flight_number = ? AND LI.Leg_number = ? AND LI.Date = ?
                   AND LI.Number_of_available_seats < A.Total_number_of_seats`,
                [flight, r.Leg_number, date]);
            expectAffected(upd, 1, '좌석 수 복구에 실패했습니다. (데이터 불일치)');
        }
        return rows.length;
    });
}
