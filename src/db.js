import mysql from 'mysql2/promise';
import 'dotenv/config';

export const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE || 'AIRLINE',
    port: Number(process.env.DB_PORT || 3306),
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    connectionLimit: 10,
});

/** 단일 쿼리 실행 */
export async function query(sql, params = []) {
    const [rows] = await pool.execute(sql, params);
    return rows;
}

/** 서비스 계층에서 던지는 "사용자에게 보여줄" 오류 */
export class AppError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const DEADLOCK = 'ER_LOCK_DEADLOCK';
const LOCK_TIMEOUT = 'ER_LOCK_WAIT_TIMEOUT';

/**
 * 트랜잭션 실행기.
 *  - fn(conn) 안의 모든 쿼리를 하나의 트랜잭션으로 묶는다.
 *  - fn 이 예외를 던지면 ROLLBACK, 정상 종료하면 COMMIT.
 *  - 데드락/락 대기 초과는 일시적인 충돌이므로 최대 3회까지 처음부터 재시도한다.
 *
 * 원본(executeTransaction)은 쿼리 배열을 순서대로 실행만 해서
 * "UPDATE가 0행에 적용됨" 같은 논리적 실패를 감지할 수 없었다.
 * 콜백 방식으로 바꿔 각 단계의 결과(affectedRows 등)를 검사할 수 있게 했다.
 */
export async function withTransaction(fn, { retries = 3 } = {}) {
    for (let attempt = 1; ; attempt++) {
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const result = await fn(conn);
            await conn.commit();
            return result;
        } catch (err) {
            await conn.rollback().catch(() => {});
            if ((err.code === DEADLOCK || err.code === LOCK_TIMEOUT) && attempt < retries) {
                await new Promise(r => setTimeout(r, 20 * attempt + Math.random() * 30));
                continue;
            }
            throw err;
        } finally {
            conn.release();
        }
    }
}

/** affectedRows 가 기대값과 다르면 예외 → 트랜잭션 롤백 */
export function expectAffected(result, expected, message) {
    if (result.affectedRows !== expected) throw new AppError(message, 409);
}

/** MySQL 오류를 화면에 보여줄 한국어 메시지로 변환 */
export function friendlyError(err) {
    if (err instanceof AppError) return err.message;
    switch (err.code) {
        case 'ER_SIGNAL_EXCEPTION':      // 트리거의 SIGNAL
            return err.sqlMessage;
        case 'ER_DUP_ENTRY':
            return '이미 존재하는 값입니다. (기본키 중복)';
        case 'ER_ROW_IS_REFERENCED_2':
            return '다른 데이터가 참조하고 있어 삭제할 수 없습니다. 연결된 데이터를 먼저 정리하세요.';
        case 'ER_NO_REFERENCED_ROW_2':
            return '참조하는 데이터(공항·항공편·항공기 등)가 존재하지 않습니다.';
        case 'ER_CHECK_CONSTRAINT_VIOLATED':
            return `입력값이 제약조건을 위반했습니다. (${err.sqlMessage})`;
        case 'ER_TRUNCATED_WRONG_VALUE':
        case 'ER_WRONG_VALUE':
            return '입력 형식이 올바르지 않습니다. (날짜/시간 형식 확인)';
        case DEADLOCK:
        case LOCK_TIMEOUT:
            return '요청이 몰려 처리하지 못했습니다. 잠시 후 다시 시도하세요.';
        default:
            console.error(err);
            return '처리 중 오류가 발생했습니다.';
    }
}
