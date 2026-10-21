import crypto from 'node:crypto';
import { query, AppError } from '../db.js';

/** scrypt$<salt>$<hash> 형식으로 저장 (원본은 평문 비밀번호) */
export function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 32).toString('hex');
    return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
    const [, salt, hash] = (stored || '').split('$');
    if (!salt || !hash) return false;
    const test = crypto.scryptSync(password, salt, 32);
    return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}

export async function login(userId, password) {
    const [user] = await query(
        'SELECT User_id, Password_hash, Name, Phone, Is_admin FROM USER WHERE User_id = ?', [userId]);
    if (!user || !verifyPassword(password || '', user.Password_hash)) {
        throw new AppError('아이디 또는 비밀번호가 올바르지 않습니다.', 401);
    }
    return { id: user.User_id, name: user.Name, phone: user.Phone, isAdmin: !!user.Is_admin };
}

export async function signup({ userId, password, name, phone }) {
    userId = (userId || '').trim();
    if (!/^[a-zA-Z0-9_]{4,20}$/.test(userId)) throw new AppError('아이디는 영문/숫자/밑줄 4~20자입니다.');
    if ((password || '').length < 4) throw new AppError('비밀번호는 4자 이상이어야 합니다.');
    if (!name?.trim()) throw new AppError('이름을 입력하세요.');
    if (!/^01[0-9]-?\d{3,4}-?\d{4}$/.test((phone || '').trim())) throw new AppError('연락처 형식을 확인하세요. (예: 010-1234-5678)');
    try {
        await query('INSERT INTO USER (User_id, Password_hash, Name, Phone, Is_admin) VALUES (?, ?, ?, ?, FALSE)',
            [userId, hashPassword(password), name.trim(), phone.trim()]);
    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') throw new AppError('이미 사용 중인 아이디입니다.');
        throw e;
    }
    return { id: userId, name: name.trim(), phone: phone.trim(), isAdmin: false };
}
