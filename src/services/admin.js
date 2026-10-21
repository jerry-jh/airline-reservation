import { query, withTransaction, expectAffected, AppError } from '../db.js';
import { seatIndex } from './booking.js';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const exists = async (sql, params) => (await query(sql, params)).length > 0;
const DAY_KO = { Mon: '월', Tue: '화', Wed: '수', Thu: '목', Fri: '금', Sat: '토', Sun: '일' };
const ko = d => DAY_KO[d] || d;
const toList = v => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const upper = v => (v || '').trim().toUpperCase();
const int = (v, label) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new AppError(`${label}는 정수여야 합니다.`);
    return n;
};

/* ----------------------------- 대시보드 ----------------------------- */
export async function dashboard() {
    const [counts] = await query(`
        SELECT
          (SELECT COUNT(*) FROM AIRPORT)  AS airports,
          (SELECT COUNT(*) FROM AIRPLANE) AS airplanes,
          (SELECT COUNT(*) FROM FLIGHT)   AS flights,
          (SELECT COUNT(*) FROM LEG_INSTANCE WHERE Date >= CURDATE()) AS upcoming,
          (SELECT COUNT(DISTINCT Booking_code) FROM SEAT_RESERVATION) AS bookings`);
    const legs = await query(`
        SELECT * FROM Leg_Status_View
        WHERE Date >= CURDATE()
        ORDER BY Date, Sch_Dep_Time LIMIT 12`);
    return { counts, legs };
}

/* ------------------------------- 공항 ------------------------------- */
export const listAirports = () => query('SELECT * FROM AIRPORT ORDER BY Airport_code');

export async function saveAirport({ code, name, city, state }) {
    code = upper(code);
    if (!/^[A-Z]{3}$/.test(code)) throw new AppError('공항 코드는 영문 대문자 3자리입니다. (예: ICN)');
    if (!name?.trim()) throw new AppError('공항 이름을 입력하세요.');
    const had = await exists('SELECT 1 FROM AIRPORT WHERE Airport_code = ?', [code]);
    await query(`
        INSERT INTO AIRPORT (Airport_code, Name, City, State) VALUES (?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE Name = VALUES(Name), City = VALUES(City), State = VALUES(State)`,
        [code, name.trim(), city?.trim() || null, state?.trim() || null]);
    return had ? '수정' : '등록';
}

export async function deleteAirport(code) {
    const [{ n }] = await query(`
        SELECT COUNT(*) n FROM FLIGHT_LEG
        WHERE Departure_airport_code = ? OR Arrival_airport_code = ?`, [code, code]);
    if (n > 0) throw new AppError(`${code} 공항을 사용하는 항공편 구간이 ${n}개 있어 삭제할 수 없습니다.`);
    const r = await query('DELETE FROM AIRPORT WHERE Airport_code = ?', [code]);
    expectAffected(r, 1, '이미 삭제된 공항입니다.');
}

/* ------------------------- 기종 / 항공기 ------------------------- */
export async function listTypes() {
    const types = await query('SELECT * FROM AIRPLANE_TYPE ORDER BY Airplane_type_name');
    const lands = await query('SELECT * FROM CAN_LAND');
    return types.map(t => ({
        ...t,
        airports: lands.filter(l => l.Airplane_type_name === t.Airplane_type_name).map(l => l.Airport_code),
    }));
}

export const listAirplanes = () => query(`
    SELECT A.*, T.Max_seats, T.Company,
           (SELECT COUNT(*) FROM LEG_INSTANCE LI WHERE LI.Airplane_id = A.Airplane_id) AS Assigned
    FROM AIRPLANE A JOIN AIRPLANE_TYPE T ON T.Airplane_type_name = A.Airplane_type_name
    ORDER BY A.Airplane_id`);

/** 기종 + 착륙 가능 공항(CAN_LAND)을 한 트랜잭션으로 저장 */
export async function saveType({ name, maxSeats, company, airports }) {
    name = (name || '').trim();
    if (!name) throw new AppError('기종 이름을 입력하세요.');
    const max = int(maxSeats, '최대 좌석 수');
    if (max <= 0) throw new AppError('최대 좌석 수는 1 이상이어야 합니다.');
    const codes = toList(airports);

    return withTransaction(async (conn) => {
        const [[had]] = await conn.execute(
            'SELECT 1 AS x FROM AIRPLANE_TYPE WHERE Airplane_type_name = ? FOR UPDATE', [name]);
        await conn.execute(`
            INSERT INTO AIRPLANE_TYPE (Airplane_type_name, Max_seats, Company) VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE Max_seats = VALUES(Max_seats), Company = VALUES(Company)`,
            [name, max, company?.trim() || null]);
        // 운항 중인 공항을 착륙 불가로 바꾸지 못하게 검사
        if (had) {
            const [inUse] = await conn.execute(`
                SELECT DISTINCT FL.Arrival_airport_code AS code
                FROM LEG_INSTANCE LI
                JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
                JOIN FLIGHT_LEG FL ON FL.Flight_number = LI.Flight_number AND FL.Leg_number = LI.Leg_number
                WHERE A.Airplane_type_name = ?
                UNION
                SELECT DISTINCT FL.Departure_airport_code
                FROM LEG_INSTANCE LI
                JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
                JOIN FLIGHT_LEG FL ON FL.Flight_number = LI.Flight_number AND FL.Leg_number = LI.Leg_number
                WHERE A.Airplane_type_name = ?`, [name, name]);
            const missing = inUse.map(x => x.code).filter(c => !codes.includes(c));
            if (missing.length) {
                throw new AppError(`이 기종이 운항 중인 공항(${missing.join(', ')})은 착륙 가능 목록에서 뺄 수 없습니다.`);
            }
        }
        await conn.execute('DELETE FROM CAN_LAND WHERE Airplane_type_name = ?', [name]);
        for (const c of codes) {
            await conn.execute('INSERT INTO CAN_LAND (Airplane_type_name, Airport_code) VALUES (?, ?)', [name, c]);
        }
        return had ? '수정' : '등록';
    });
}

export async function deleteType(name) {
    const r = await query('DELETE FROM AIRPLANE_TYPE WHERE Airplane_type_name = ?', [name]);
    expectAffected(r, 1, '이미 삭제된 기종입니다.');
}

/**
 * 항공기 저장.
 * 이미 운항 일정에 배정된 항공기의 좌석 수를 바꾸면 각 운항의 잔여 좌석도
 * (새 좌석 수 - 예약 수)로 다시 계산해야 하므로 트랜잭션으로 처리한다.
 */
export async function saveAirplane({ id, type, seats }) {
    const airplaneId = int(id, '항공기 ID');
    const total = int(seats, '좌석 수');
    return withTransaction(async (conn) => {
        const [[t]] = await conn.execute('SELECT Max_seats FROM AIRPLANE_TYPE WHERE Airplane_type_name = ?', [type]);
        if (!t) throw new AppError('먼저 기종을 등록하세요.');
        if (total <= 0 || total > t.Max_seats) {
            throw new AppError(`좌석 수는 1 ~ ${t.Max_seats}(기종 최대) 사이여야 합니다.`);
        }
        const [[old]] = await conn.execute(
            'SELECT Airplane_type_name FROM AIRPLANE WHERE Airplane_id = ? FOR UPDATE', [airplaneId]);
        if (!old) {
            await conn.execute(
                'INSERT INTO AIRPLANE (Airplane_id, Total_number_of_seats, Airplane_type_name) VALUES (?, ?, ?)',
                [airplaneId, total, type]);
            return '등록';
        }
        if (old.Airplane_type_name !== type) {
            const [[bad]] = await conn.execute(`
                SELECT COUNT(*) n FROM LEG_INSTANCE LI
                JOIN FLIGHT_LEG FL ON FL.Flight_number = LI.Flight_number AND FL.Leg_number = LI.Leg_number
                WHERE LI.Airplane_id = ?
                  AND (NOT EXISTS (SELECT 1 FROM CAN_LAND WHERE Airplane_type_name = ? AND Airport_code = FL.Arrival_airport_code)
                    OR NOT EXISTS (SELECT 1 FROM CAN_LAND WHERE Airplane_type_name = ? AND Airport_code = FL.Departure_airport_code))`,
                [airplaneId, type, type]);
            if (bad.n > 0) throw new AppError(`새 기종으로는 운항할 수 없는 일정이 ${bad.n}건 있습니다.`);
        }
        // 예약 수보다 좌석을 줄일 수 없음
        const [[over]] = await conn.execute(`
            SELECT MAX(A.Total_number_of_seats - LI.Number_of_available_seats) AS reserved
            FROM LEG_INSTANCE LI JOIN AIRPLANE A ON A.Airplane_id = LI.Airplane_id
            WHERE LI.Airplane_id = ? FOR UPDATE`, [airplaneId]);
        if (over.reserved !== null && total < over.reserved) {
            throw new AppError(`이미 ${over.reserved}석이 예약된 운항이 있어 좌석 수를 ${total}로 줄일 수 없습니다.`);
        }
        await conn.execute(
            'UPDATE AIRPLANE SET Total_number_of_seats = ?, Airplane_type_name = ? WHERE Airplane_id = ?',
            [total, type, airplaneId]);
        // 배정된 운항의 잔여 좌석 = 새 좌석 수 - 예약 수
        await conn.execute(`
            UPDATE LEG_INSTANCE LI
               SET LI.Number_of_available_seats = ? - (
                   SELECT COUNT(*) FROM SEAT_RESERVATION SR
                   WHERE SR.Flight_number = LI.Flight_number AND SR.Leg_number = LI.Leg_number AND SR.Date = LI.Date)
             WHERE LI.Airplane_id = ?`, [total, airplaneId]);
        return '수정';
    });
}

export async function deleteAirplane(id) {
    const [{ n }] = await query('SELECT COUNT(*) n FROM LEG_INSTANCE WHERE Airplane_id = ?', [id]);
    if (n > 0) throw new AppError(`운항 일정 ${n}건에 배정된 항공기라 삭제할 수 없습니다.`);
    const r = await query('DELETE FROM AIRPLANE WHERE Airplane_id = ?', [id]);
    expectAffected(r, 1, '이미 삭제된 항공기입니다.');
}

/* ---------------------- 항공편 / 구간 / 운임 ---------------------- */
export async function listFlights() {
    const flights = await query('SELECT * FROM FLIGHT ORDER BY Flight_number');
    const legs = await query('SELECT * FROM FLIGHT_LEG ORDER BY Flight_number, Leg_number');
    const fares = await query('SELECT * FROM FARE ORDER BY Flight_number, Amount');
    return flights.map(f => ({
        ...f,
        days: f.Weekdays.split(','),
        legs: legs.filter(l => l.Flight_number === f.Flight_number),
        fares: fares.filter(x => x.Flight_number === f.Flight_number),
    }));
}

export async function saveFlight({ number, airline, weekdays }) {
    number = upper(number);
    if (!/^[A-Z0-9]{2,10}$/.test(number)) throw new AppError('편명은 영문/숫자 2~10자입니다. (예: KE011)');
    if (!airline?.trim()) throw new AppError('항공사를 입력하세요.');
    const days = toList(weekdays).filter(d => WEEKDAYS.includes(d));
    if (days.length === 0) throw new AppError('운항 요일을 하나 이상 선택하세요.');
    // 이미 잡힌 운항 일정의 요일을 빼는 경우 차단
    const scheduled = await query(
        'SELECT DISTINCT DATE_FORMAT(Date, "%a") d FROM LEG_INSTANCE WHERE Flight_number = ?', [number]);
    const removed = scheduled.map(s => s.d).filter(d => !days.includes(d));
    if (removed.length) throw new AppError(`이미 ${removed.map(ko).join(', ')}요일 운항 일정이 있어 해당 요일을 뺄 수 없습니다.`);
    const had = await exists('SELECT 1 FROM FLIGHT WHERE Flight_number = ?', [number]);
    await query(`
        INSERT INTO FLIGHT (Flight_number, Airline, Weekdays) VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE Airline = VALUES(Airline), Weekdays = VALUES(Weekdays)`,
        [number, airline.trim(), days.join(',')]);
    return had ? '수정' : '등록';
}

export async function deleteFlight(number) {
    const [{ n }] = await query('SELECT COUNT(*) n FROM SEAT_RESERVATION WHERE Flight_number = ?', [number]);
    if (n > 0) throw new AppError(`예약 ${n}건이 있는 항공편은 삭제할 수 없습니다. 예약을 먼저 정리하세요.`);
    const r = await query('DELETE FROM FLIGHT WHERE Flight_number = ?', [number]);
    expectAffected(r, 1, '이미 삭제된 항공편입니다.');
}

function checkLegInput({ dep, arr, depTime, arrTime }) {
    if (!/^[A-Z]{3}$/.test(dep) || !/^[A-Z]{3}$/.test(arr)) throw new AppError('공항을 선택하세요.');
    if (dep === arr) throw new AppError('출발 공항과 도착 공항이 같을 수 없습니다.');
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(depTime || '') || !/^\d{2}:\d{2}(:\d{2})?$/.test(arrTime || '')) {
        throw new AppError('예정 시각을 HH:MM 형식으로 입력하세요.');
    }
}

/** 구간 저장. 앞 구간 도착 공항 = 다음 구간 출발 공항(연결성)도 검사 */
async function upsertLeg(conn, { flight, leg, dep, arr, depTime, arrTime }) {
    const [[prev]] = await conn.execute(
        'SELECT Arrival_airport_code a FROM FLIGHT_LEG WHERE Flight_number = ? AND Leg_number = ?', [flight, leg - 1]);
    if (leg > 1 && !prev) throw new AppError(`${leg - 1}구간을 먼저 등록하세요. 구간 번호는 1부터 차례로 씁니다.`);
    if (prev && prev.a !== dep) throw new AppError(`${leg - 1}구간 도착 공항(${prev.a})과 ${leg}구간 출발 공항이 달라요.`);
    const [[next]] = await conn.execute(
        'SELECT Departure_airport_code d FROM FLIGHT_LEG WHERE Flight_number = ? AND Leg_number = ?', [flight, leg + 1]);
    if (next && next.d !== arr) throw new AppError(`${leg + 1}구간 출발 공항(${next.d})과 도착 공항이 달라요.`);

    const [r] = await conn.execute(`
        INSERT INTO FLIGHT_LEG (Flight_number, Leg_number, Departure_airport_code, Scheduled_departure_time,
                                Arrival_airport_code, Scheduled_arrival_time)
        VALUES (?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE Departure_airport_code = VALUES(Departure_airport_code),
            Scheduled_departure_time = VALUES(Scheduled_departure_time),
            Arrival_airport_code = VALUES(Arrival_airport_code),
            Scheduled_arrival_time = VALUES(Scheduled_arrival_time)`,
        [flight, leg, dep, depTime, arr, arrTime]);
    return r;
}

export async function saveLeg(input) {
    const data = { ...input, flight: upper(input.flight), leg: int(input.leg, '구간 번호'),
                   dep: upper(input.dep), arr: upper(input.arr) };
    checkLegInput(data);
    return withTransaction(async (conn) => {
        const [[old]] = await conn.execute(
            'SELECT * FROM FLIGHT_LEG WHERE Flight_number = ? AND Leg_number = ? FOR UPDATE', [data.flight, data.leg]);
        if (old && (old.Departure_airport_code !== data.dep || old.Arrival_airport_code !== data.arr)) {
            const [[c]] = await conn.execute(
                'SELECT COUNT(*) n FROM LEG_INSTANCE WHERE Flight_number = ? AND Leg_number = ?', [data.flight, data.leg]);
            if (c.n > 0) throw new AppError(`운항 일정이 ${c.n}건 있는 구간은 공항을 바꿀 수 없습니다. (시각만 수정 가능)`);
        }
        await upsertLeg(conn, data);
        return old ? '수정' : '등록';
    });
}

export async function deleteLeg(flight, leg) {
    leg = int(leg, '구간 번호');
    const [{ n }] = await query(
        'SELECT COUNT(*) n FROM FLIGHT_LEG WHERE Flight_number = ? AND Leg_number > ?', [flight, leg]);
    if (n > 0) throw new AppError('마지막 구간부터 삭제하세요. (중간 구간을 지우면 경로가 끊깁니다)');
    const [{ r: reserved }] = await query(
        'SELECT COUNT(*) r FROM SEAT_RESERVATION WHERE Flight_number = ? AND Leg_number = ?', [flight, leg]);
    if (reserved > 0) throw new AppError(`예약 ${reserved}건이 있는 구간은 삭제할 수 없습니다.`);
    const r = await query('DELETE FROM FLIGHT_LEG WHERE Flight_number = ? AND Leg_number = ?', [flight, leg]);
    expectAffected(r, 1, '이미 삭제된 구간입니다.');
}

export async function saveFare({ flight, code, amount, restrictions }) {
    code = upper(code);
    if (!/^[A-Z0-9]{1,10}$/.test(code)) throw new AppError('운임 코드는 영문/숫자 1~10자입니다. (예: Y)');
    const amt = Number(amount);
    if (!(amt >= 0)) throw new AppError('운임은 0 이상이어야 합니다.');
    const had = await exists('SELECT 1 FROM FARE WHERE Flight_number = ? AND Fare_code = ?', [upper(flight), code]);
    await query(`
        INSERT INTO FARE (Flight_number, Fare_code, Amount, Restrictions) VALUES (?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE Amount = VALUES(Amount), Restrictions = VALUES(Restrictions)`,
        [upper(flight), code, amt, restrictions?.trim() || null]);
    return had ? '수정' : '등록';
}

export async function deleteFare(flight, code) {
    const r = await query('DELETE FROM FARE WHERE Flight_number = ? AND Fare_code = ?', [flight, code]);
    expectAffected(r, 1, '이미 삭제된 운임입니다.');
}

/* --------------------------- 운항 일정 --------------------------- */
export const listSchedules = () => query(`
    SELECT * FROM Leg_Status_View ORDER BY Date DESC, Flight_number, Leg_number`);

/**
 * 운항 일정(LEG_INSTANCE) 등록 — 과제 명세의 제약조건을 순서대로 검사하는 트랜잭션
 *  1. FLIGHT 에 편명이 있어야 함
 *  2. 출발/도착 공항이 AIRPORT 에 있어야 함
 *  3. FLIGHT_LEG 에 (편명, 구간)이 없으면 먼저 FLIGHT_LEG 에 삽입,
 *     있으면 입력한 공항이 기존 구간과 일치해야 함
 *  4. AIRPLANE 에 항공기가 있어야 함
 *  5. 항공기 기종이 출발·도착 공항에 착륙 가능 (CAN_LAND)
 *  6. 잔여 좌석 = 항공기 좌석 수 (AIRPLANE_TYPE 최대 이내)
 *  7. 날짜의 요일이 운항 요일에 포함
 * 같은 내용을 트리거(trg_leg_instance_bi)도 한 번 더 검사한다.
 */
export async function createSchedule(input) {
    const flight = upper(input.flight);
    const leg = int(input.leg, '구간 번호');
    const dep = upper(input.dep), arr = upper(input.arr);
    const airplaneId = int(input.airplane, '항공기 ID');
    const date = input.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new AppError('운항 날짜를 선택하세요.');

    return withTransaction(async (conn) => {
        const [[f]] = await conn.execute('SELECT Weekdays FROM FLIGHT WHERE Flight_number = ?', [flight]);
        if (!f) throw new AppError(`항공편 ${flight}이(가) 없습니다. 항공편 메뉴에서 먼저 등록하세요.`);

        const [aps] = await conn.execute(
            'SELECT Airport_code FROM AIRPORT WHERE Airport_code IN (?, ?)', [dep, arr]);
        if (aps.length < (dep === arr ? 1 : 2)) throw new AppError('등록되지 않은 공항 코드가 있습니다.');

        const [[existing]] = await conn.execute(
            'SELECT * FROM FLIGHT_LEG WHERE Flight_number = ? AND Leg_number = ? FOR UPDATE', [flight, leg]);
        let legCreated = false;
        if (!existing) {
            checkLegInput({ dep, arr, depTime: input.depTime, arrTime: input.arrTime });
            await upsertLeg(conn, { flight, leg, dep, arr, depTime: input.depTime, arrTime: input.arrTime });
            legCreated = true;
        } else if (existing.Departure_airport_code !== dep || existing.Arrival_airport_code !== arr) {
            throw new AppError(`${flight} ${leg}구간은 ${existing.Departure_airport_code} → ${existing.Arrival_airport_code} 입니다. 공항을 확인하세요.`);
        }

        const [[plane]] = await conn.execute(
            'SELECT Total_number_of_seats, Airplane_type_name FROM AIRPLANE WHERE Airplane_id = ?', [airplaneId]);
        if (!plane) throw new AppError(`항공기 ${airplaneId}이(가) 없습니다.`);

        const [land] = await conn.execute(
            'SELECT Airport_code FROM CAN_LAND WHERE Airplane_type_name = ? AND Airport_code IN (?, ?)',
            [plane.Airplane_type_name, dep, arr]);
        const landable = land.map(l => l.Airport_code);
        const cannot = [dep, arr].filter(c => !landable.includes(c));
        if (cannot.length) {
            throw new AppError(`${plane.Airplane_type_name} 기종은 ${[...new Set(cannot)].join(', ')}에 착륙할 수 없습니다. (CAN_LAND)`);
        }

        const day = new Date(date + 'T00:00:00Z').toUTCString().slice(0, 3);
        if (!f.Weekdays.split(',').includes(day)) {
            throw new AppError(`${date}은(는) ${ko(day)}요일입니다. ${flight} 운항 요일(${f.Weekdays.split(',').map(ko).join(' ')})이 아닙니다.`);
        }

        await conn.execute(`
            INSERT INTO LEG_INSTANCE (Flight_number, Leg_number, Date, Number_of_available_seats, Airplane_id,
                                      Departure_airport_code, Arrival_airport_code)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [flight, leg, date, plane.Total_number_of_seats, airplaneId, dep, arr]);
        return legCreated;
    });
}

/**
 * 운항 일정 수정: 항공기 교체, 실제 출발/도착 시각 기록.
 * 항공기를 바꾸면 잔여 좌석 = 새 항공기 좌석 - 예약 수 로 다시 계산하고,
 * 예약된 좌석 번호가 새 항공기에 없으면 거부한다.
 */
export async function updateSchedule({ flight, leg, date, airplane, depActual, arrActual }) {
    const airplaneId = int(airplane, '항공기 ID');
    return withTransaction(async (conn) => {
        const [[li]] = await conn.execute(`
            SELECT * FROM LEG_INSTANCE WHERE Flight_number = ? AND Leg_number = ? AND Date = ? FOR UPDATE`,
            [flight, leg, date]);
        if (!li) throw new AppError('운항 일정을 찾을 수 없습니다.', 404);
        const [[plane]] = await conn.execute(
            'SELECT Total_number_of_seats FROM AIRPLANE WHERE Airplane_id = ?', [airplaneId]);
        if (!plane) throw new AppError(`항공기 ${airplaneId}이(가) 없습니다.`);

        const [seats] = await conn.execute(
            'SELECT Seat_number FROM SEAT_RESERVATION WHERE Flight_number = ? AND Leg_number = ? AND Date = ?',
            [flight, leg, date]);
        if (seats.length > plane.Total_number_of_seats) {
            throw new AppError(`예약이 ${seats.length}석인데 새 항공기는 ${plane.Total_number_of_seats}석입니다.`);
        }
        const outside = seats.filter(s => seatIndex(s.Seat_number) > plane.Total_number_of_seats);
        if (outside.length) {
            throw new AppError(`새 항공기에 없는 좌석이 예약되어 있습니다: ${outside.map(s => s.Seat_number).join(', ')}`);
        }
        const toDt = v => (v ? v.replace('T', ' ') + (v.length === 16 ? ':00' : '') : null);
        await conn.execute(`
            UPDATE LEG_INSTANCE
               SET Airplane_id = ?, Number_of_available_seats = ?, Departure_time = ?, Arrival_time = ?
             WHERE Flight_number = ? AND Leg_number = ? AND Date = ?`,
            [airplaneId, plane.Total_number_of_seats - seats.length, toDt(depActual), toDt(arrActual),
             flight, leg, date]);
    });
}

export async function deleteSchedule(flight, leg, date) {
    const [{ n }] = await query(
        'SELECT COUNT(*) n FROM SEAT_RESERVATION WHERE Flight_number = ? AND Leg_number = ? AND Date = ?',
        [flight, leg, date]);
    if (n > 0) throw new AppError(`예약 ${n}건이 있는 운항은 삭제할 수 없습니다.`);
    const r = await query('DELETE FROM LEG_INSTANCE WHERE Flight_number = ? AND Leg_number = ? AND Date = ?',
        [flight, leg, date]);
    expectAffected(r, 1, '이미 삭제된 운항 일정입니다.');
}

export async function scheduleDetail(flight, leg, date) {
    const [li] = await query(
        'SELECT * FROM Leg_Status_View WHERE Flight_number = ? AND Leg_number = ? AND Date = ?', [flight, leg, date]);
    if (!li) throw new AppError('운항 일정을 찾을 수 없습니다.', 404);
    const passengers = await query(`
        SELECT Seat_number, Customer_name, Customer_phone, Booking_code, Fare_code, User_id, Reserved_at
        FROM SEAT_RESERVATION WHERE Flight_number = ? AND Leg_number = ? AND Date = ?
        ORDER BY CAST(REGEXP_SUBSTR(Seat_number, '^[0-9]+') AS UNSIGNED), Seat_number`, [flight, leg, date]);
    return { li, passengers };
}

export { WEEKDAYS };
