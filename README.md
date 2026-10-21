# AIRLINE 예약 시스템 v2

MySQL + Node.js(Express, Handlebars)로 만든 항공권 예약 시스템입니다.
인하대 데이터베이스설계(EEC4408) 텀프로젝트를 다시 점검해 고친 버전이고, 수정 내역은 [CHANGES.md](CHANGES.md)에 있습니다.

## 실행

준비물: Node.js 20 이상, MySQL 8.0.16 이상

```bash
# 1) DB 생성 (기존 AIRLINE DB를 지우고 새로 만듭니다)
mysql -u root -p --default-character-set=utf8mb4 < sql/airline.sql
#    Workbench라면 sql/airline.sql 을 열어 전체 실행

# 2) 환경 변수
cp .env.example .env      # Windows: copy .env.example .env
#    .env 의 DB_PASSWORD 를 본인 MySQL 비밀번호로 수정

# 3) 실행
npm install
npm start                 # http://localhost:3000
```

예시 계정: 관리자 `admin / 1234`, 사용자 `testuser / 1234`
예시 운항은 2026-11-20 ~ 11-28 입니다. (예: ICN → GMP, 11-21 검색 시 OZ201 경유편)

## 트랜잭션 검증

```bash
npm run test:concurrency
```

2026-11-28 운항분을 초기화하고 동시 예약·취소를 실행해 초과 예약이 없는지,
좌석 수와 예약 행 수가 항상 일치하는지 확인합니다.

## 구조

```
sql/airline.sql            스키마, 트리거, 인덱스, 뷰, 예시 데이터
src/app.js                 서버 설정, 인증 미들웨어
src/db.js                  커넥션 풀, 트랜잭션 실행기, 오류 메시지 변환
src/services/booking.js    검색, 예약/취소 트랜잭션, 좌석 배치
src/services/admin.js      공항·기종·항공기·항공편·운항 일정 관리
src/services/auth.js       로그인, 회원가입 (scrypt 해시)
src/routes/                URL 라우팅
views/                     Handlebars 화면
public/style.css           스타일
tests/concurrency.js       동시성 테스트
```
