-- =====================================================================
--  AIRLINE 데이터베이스 v2
--  (원본 대비 변경점은 CHANGES.md 참고)
--  MySQL 8.0.16 이상 (CHECK 제약조건, REGEXP_LIKE 사용)
-- =====================================================================
SET NAMES utf8mb4;
DROP DATABASE IF EXISTS AIRLINE;
CREATE DATABASE AIRLINE DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE AIRLINE;

-- ---------------------------------------------------------------------
-- 1. AIRPORT
-- ---------------------------------------------------------------------
CREATE TABLE AIRPORT (
    Airport_code CHAR(3)      NOT NULL,
    Name         VARCHAR(100) NOT NULL,
    City         VARCHAR(50),
    State        VARCHAR(50),
    PRIMARY KEY (Airport_code),
    CONSTRAINT chk_airport_code CHECK (REGEXP_LIKE(Airport_code, '^[A-Z]{3}$', 'c'))
);

-- ---------------------------------------------------------------------
-- 2. AIRPLANE_TYPE
-- ---------------------------------------------------------------------
CREATE TABLE AIRPLANE_TYPE (
    Airplane_type_name VARCHAR(50)  NOT NULL,
    Max_seats          INT          NOT NULL,
    Company            VARCHAR(100),
    PRIMARY KEY (Airplane_type_name),
    CONSTRAINT chk_type_max_seats CHECK (Max_seats > 0)
);

-- ---------------------------------------------------------------------
-- 3. AIRPLANE
--    Total_number_of_seats <= AIRPLANE_TYPE.Max_seats 는 테이블 간 조건이라
--    CHECK로 표현할 수 없으므로 트리거(trg_airplane_*)로 강제한다.
-- ---------------------------------------------------------------------
CREATE TABLE AIRPLANE (
    Airplane_id           INT         NOT NULL,
    Total_number_of_seats INT         NOT NULL,
    Airplane_type_name    VARCHAR(50) NOT NULL,
    PRIMARY KEY (Airplane_id),
    CONSTRAINT fk_airplane_type FOREIGN KEY (Airplane_type_name)
        REFERENCES AIRPLANE_TYPE(Airplane_type_name)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT chk_airplane_seats CHECK (Total_number_of_seats > 0)
);

-- ---------------------------------------------------------------------
-- 4. CAN_LAND (AIRPLANE_TYPE : AIRPORT = N : M)
-- ---------------------------------------------------------------------
CREATE TABLE CAN_LAND (
    Airplane_type_name VARCHAR(50) NOT NULL,
    Airport_code       CHAR(3)     NOT NULL,
    PRIMARY KEY (Airplane_type_name, Airport_code),
    CONSTRAINT fk_canland_type FOREIGN KEY (Airplane_type_name)
        REFERENCES AIRPLANE_TYPE(Airplane_type_name)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_canland_airport FOREIGN KEY (Airport_code)
        REFERENCES AIRPORT(Airport_code)
        ON UPDATE CASCADE ON DELETE CASCADE
);

-- ---------------------------------------------------------------------
-- 5. FLIGHT
-- ---------------------------------------------------------------------
CREATE TABLE FLIGHT (
    Flight_number VARCHAR(10)  NOT NULL,
    Airline       VARCHAR(100) NOT NULL,
    Weekdays      SET('Mon','Tue','Wed','Thu','Fri','Sat','Sun') NOT NULL,
    PRIMARY KEY (Flight_number),
    CONSTRAINT chk_flight_weekdays CHECK (Weekdays <> '')
);

-- ---------------------------------------------------------------------
-- 6. FARE
-- ---------------------------------------------------------------------
CREATE TABLE FARE (
    Flight_number VARCHAR(10)   NOT NULL,
    Fare_code     VARCHAR(10)   NOT NULL,
    Amount        DECIMAL(10,2) NOT NULL,
    Restrictions  TEXT,
    PRIMARY KEY (Flight_number, Fare_code),
    CONSTRAINT fk_fare_flight FOREIGN KEY (Flight_number)
        REFERENCES FLIGHT(Flight_number)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT chk_fare_amount CHECK (Amount >= 0)
);

-- ---------------------------------------------------------------------
-- 7. FLIGHT_LEG
-- ---------------------------------------------------------------------
CREATE TABLE FLIGHT_LEG (
    Flight_number            VARCHAR(10) NOT NULL,
    Leg_number               INT         NOT NULL,
    Departure_airport_code   CHAR(3)     NOT NULL,
    Scheduled_departure_time TIME        NOT NULL,
    Arrival_airport_code     CHAR(3)     NOT NULL,
    Scheduled_arrival_time   TIME        NOT NULL,
    PRIMARY KEY (Flight_number, Leg_number),
    CONSTRAINT fk_leg_flight FOREIGN KEY (Flight_number)
        REFERENCES FLIGHT(Flight_number)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_leg_dep FOREIGN KEY (Departure_airport_code)
        REFERENCES AIRPORT(Airport_code)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_leg_arr FOREIGN KEY (Arrival_airport_code)
        REFERENCES AIRPORT(Airport_code)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT chk_leg_number CHECK (Leg_number > 0)
    -- 출발 공항 <> 도착 공항 : FK(ON UPDATE CASCADE) 컬럼은 CHECK에 쓸 수 없어 트리거로 검사
);

-- ---------------------------------------------------------------------
-- 8. LEG_INSTANCE
--    과제 명세대로 실제 출발/도착 공항(회항 등)과 실제 시각을 함께 보관한다.
--    다음 조건은 트리거(trg_leg_instance_*)로 강제한다.
--      - 투입 항공기의 기종이 출발·도착 공항에 착륙 가능해야 함 (CAN_LAND)
--      - 운항일(Date)의 요일이 FLIGHT.Weekdays 에 포함되어야 함
--      - 신규 등록 시 잔여 좌석 = 투입 항공기 좌석 수
--      - 잔여 좌석은 0 이상, 항공기 좌석 수 이하
-- ---------------------------------------------------------------------
CREATE TABLE LEG_INSTANCE (
    Flight_number             VARCHAR(10) NOT NULL,
    Leg_number                INT         NOT NULL,
    Date                      DATE        NOT NULL,
    Number_of_available_seats INT         NOT NULL,
    Airplane_id               INT         NOT NULL,
    Departure_airport_code    CHAR(3),
    Departure_time            DATETIME,
    Arrival_airport_code      CHAR(3),
    Arrival_time              DATETIME,
    PRIMARY KEY (Flight_number, Leg_number, Date),
    CONSTRAINT fk_li_leg FOREIGN KEY (Flight_number, Leg_number)
        REFERENCES FLIGHT_LEG(Flight_number, Leg_number)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_li_airplane FOREIGN KEY (Airplane_id)
        REFERENCES AIRPLANE(Airplane_id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_li_dep FOREIGN KEY (Departure_airport_code)
        REFERENCES AIRPORT(Airport_code)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_li_arr FOREIGN KEY (Arrival_airport_code)
        REFERENCES AIRPORT(Airport_code)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT chk_li_seats CHECK (Number_of_available_seats >= 0)
);

-- ---------------------------------------------------------------------
-- 9. USER  (원본: 평문 비밀번호 → v2: scrypt 해시 저장)
-- ---------------------------------------------------------------------
CREATE TABLE USER (
    User_id       VARCHAR(50)  NOT NULL,
    Password_hash VARCHAR(200) NOT NULL,
    Name          VARCHAR(100) NOT NULL,
    Phone         VARCHAR(20),
    Is_admin      BOOLEAN      NOT NULL DEFAULT FALSE,
    PRIMARY KEY (User_id)
);

-- ---------------------------------------------------------------------
-- 10. SEAT_RESERVATION
--     - Booking_code : 경유편(여러 구간)을 한 번에 예약할 때 구간 예약들을 묶는 번호
--     - User_id      : 예약한 계정 (취소 권한 확인용)
--     - Fare_code    : 선택한 운임
--     좌석 번호 형식(행번호+A~F)은 CHECK로, 항공기 좌석 수 초과 여부는 트리거로 검사.
-- ---------------------------------------------------------------------
CREATE TABLE SEAT_RESERVATION (
    Flight_number  VARCHAR(10)  NOT NULL,
    Leg_number     INT          NOT NULL,
    Date           DATE         NOT NULL,
    Seat_number    VARCHAR(5)   NOT NULL,
    Customer_name  VARCHAR(100) NOT NULL,
    Customer_phone VARCHAR(20)  NOT NULL,
    Booking_code   CHAR(8)      NOT NULL,
    Fare_code      VARCHAR(10),
    User_id        VARCHAR(50),
    Reserved_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (Flight_number, Leg_number, Date, Seat_number),
    CONSTRAINT fk_sr_li FOREIGN KEY (Flight_number, Leg_number, Date)
        REFERENCES LEG_INSTANCE(Flight_number, Leg_number, Date)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_sr_fare FOREIGN KEY (Flight_number, Fare_code)
        REFERENCES FARE(Flight_number, Fare_code)
        ON UPDATE CASCADE ON DELETE RESTRICT,   -- 예약이 걸린 운임은 삭제 불가
    CONSTRAINT fk_sr_user FOREIGN KEY (User_id)
        REFERENCES USER(User_id)
        ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT chk_sr_seat CHECK (REGEXP_LIKE(Seat_number, '^[1-9][0-9]{0,2}[A-F]$', 'c'))
);

-- =====================================================================
-- 트리거: 테이블 간 제약조건 (CHECK로 표현 불가한 것들)
-- 애플리케이션에서도 같은 내용을 먼저 검사해 친절한 메시지를 주지만,
-- 관리 도구로 직접 INSERT 하는 경우까지 막기 위해 DB에도 둔다.
-- =====================================================================
DELIMITER //

-- 항공기 좌석 수는 기종 최대 좌석 수를 넘을 수 없음
CREATE TRIGGER trg_airplane_bi BEFORE INSERT ON AIRPLANE FOR EACH ROW
BEGIN
    IF NEW.Total_number_of_seats > (SELECT Max_seats FROM AIRPLANE_TYPE
                                    WHERE Airplane_type_name = NEW.Airplane_type_name) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '항공기 좌석 수가 기종 최대 좌석 수를 초과합니다.';
    END IF;
END//

CREATE TRIGGER trg_airplane_bu BEFORE UPDATE ON AIRPLANE FOR EACH ROW
BEGIN
    IF NEW.Total_number_of_seats > (SELECT Max_seats FROM AIRPLANE_TYPE
                                    WHERE Airplane_type_name = NEW.Airplane_type_name) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '항공기 좌석 수가 기종 최대 좌석 수를 초과합니다.';
    END IF;
END//

-- 구간의 출발/도착 공항은 달라야 함
CREATE TRIGGER trg_flight_leg_bi BEFORE INSERT ON FLIGHT_LEG FOR EACH ROW
BEGIN
    IF NEW.Departure_airport_code = NEW.Arrival_airport_code THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '출발 공항과 도착 공항이 같을 수 없습니다.';
    END IF;
END//

CREATE TRIGGER trg_flight_leg_bu BEFORE UPDATE ON FLIGHT_LEG FOR EACH ROW
BEGIN
    IF NEW.Departure_airport_code = NEW.Arrival_airport_code THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '출발 공항과 도착 공항이 같을 수 없습니다.';
    END IF;
END//

-- 기종 최대 좌석 수를 줄일 때 이미 등록된 항공기보다 작아지면 안 됨
CREATE TRIGGER trg_type_bu BEFORE UPDATE ON AIRPLANE_TYPE FOR EACH ROW
BEGIN
    IF EXISTS (SELECT 1 FROM AIRPLANE WHERE Airplane_type_name = OLD.Airplane_type_name
               AND Total_number_of_seats > NEW.Max_seats) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '이 기종으로 등록된 항공기 중 새 최대 좌석 수보다 좌석이 많은 항공기가 있습니다.';
    END IF;
END//

CREATE TRIGGER trg_leg_instance_bi BEFORE INSERT ON LEG_INSTANCE FOR EACH ROW
BEGIN
    DECLARE v_type  VARCHAR(50);
    DECLARE v_seats INT;
    DECLARE v_dep   CHAR(3);
    DECLARE v_arr   CHAR(3);
    DECLARE v_days  VARCHAR(40);

    SELECT Airplane_type_name, Total_number_of_seats INTO v_type, v_seats
      FROM AIRPLANE WHERE Airplane_id = NEW.Airplane_id;
    SELECT Departure_airport_code, Arrival_airport_code INTO v_dep, v_arr
      FROM FLIGHT_LEG WHERE Flight_number = NEW.Flight_number AND Leg_number = NEW.Leg_number;
    SELECT Weekdays INTO v_days FROM FLIGHT WHERE Flight_number = NEW.Flight_number;

    -- 실제 공항이 비어 있으면 예정 공항으로 채움
    SET NEW.Departure_airport_code = COALESCE(NEW.Departure_airport_code, v_dep);
    SET NEW.Arrival_airport_code   = COALESCE(NEW.Arrival_airport_code, v_arr);

    IF NOT EXISTS (SELECT 1 FROM CAN_LAND WHERE Airplane_type_name = v_type
                   AND Airport_code = NEW.Arrival_airport_code) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '투입 항공기 기종이 도착 공항에 착륙할 수 없습니다 (CAN_LAND).';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM CAN_LAND WHERE Airplane_type_name = v_type
                   AND Airport_code = NEW.Departure_airport_code) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '투입 항공기 기종이 출발 공항에서 운항할 수 없습니다 (CAN_LAND).';
    END IF;
    IF FIND_IN_SET(DATE_FORMAT(NEW.Date, '%a'), v_days) = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '운항일의 요일이 항공편 운항 요일(Weekdays)에 포함되지 않습니다.';
    END IF;
    IF NEW.Number_of_available_seats <> v_seats THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '신규 운항의 잔여 좌석 수는 투입 항공기 좌석 수와 같아야 합니다.';
    END IF;
END//

CREATE TRIGGER trg_leg_instance_bu BEFORE UPDATE ON LEG_INSTANCE FOR EACH ROW
BEGIN
    DECLARE v_type  VARCHAR(50);
    DECLARE v_seats INT;

    SELECT Airplane_type_name, Total_number_of_seats INTO v_type, v_seats
      FROM AIRPLANE WHERE Airplane_id = NEW.Airplane_id;

    IF NEW.Airplane_id <> OLD.Airplane_id
       OR NOT (NEW.Arrival_airport_code <=> OLD.Arrival_airport_code)
       OR NOT (NEW.Departure_airport_code <=> OLD.Departure_airport_code) THEN
        IF NOT EXISTS (SELECT 1 FROM CAN_LAND WHERE Airplane_type_name = v_type
                       AND Airport_code = NEW.Arrival_airport_code)
           OR NOT EXISTS (SELECT 1 FROM CAN_LAND WHERE Airplane_type_name = v_type
                       AND Airport_code = NEW.Departure_airport_code) THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '변경한 항공기 기종이 해당 공항에서 운항할 수 없습니다 (CAN_LAND).';
        END IF;
    END IF;
    IF NEW.Number_of_available_seats > v_seats THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '잔여 좌석 수가 항공기 좌석 수를 초과할 수 없습니다.';
    END IF;
END//

-- 좌석 번호가 투입 항공기 좌석 범위(한 줄 6석, A~F) 안에 있어야 함
CREATE TRIGGER trg_seat_reservation_bi BEFORE INSERT ON SEAT_RESERVATION FOR EACH ROW
BEGIN
    DECLARE v_seats INT;
    DECLARE v_index INT;
    SELECT A.Total_number_of_seats INTO v_seats
      FROM LEG_INSTANCE LI JOIN AIRPLANE A ON LI.Airplane_id = A.Airplane_id
     WHERE LI.Flight_number = NEW.Flight_number AND LI.Leg_number = NEW.Leg_number
       AND LI.Date = NEW.Date;
    SET v_index = (CAST(REGEXP_SUBSTR(NEW.Seat_number, '^[0-9]+') AS UNSIGNED) - 1) * 6
                + (ASCII(RIGHT(NEW.Seat_number, 1)) - 64);
    IF v_index > v_seats THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '존재하지 않는 좌석 번호입니다 (항공기 좌석 수 초과).';
    END IF;
END//

DELIMITER ;

-- =====================================================================
-- 인덱스
--   PK/FK로 자동 생성되는 인덱스 외에, 실제 쿼리의 WHERE/ORDER BY에 맞춰 추가.
--   원본의 idx_flight_airline, idx_airport_city_state 는 사용하는 쿼리가 없어 제거.
-- =====================================================================
-- 항공편 검색: 출발 공항으로 시작 구간을 찾음 (도착 공항은 FK 인덱스 사용)
CREATE INDEX idx_leg_dep_arr      ON FLIGHT_LEG (Departure_airport_code, Arrival_airport_code);
-- 관리자 운항 일정 목록/대시보드: 날짜 범위 조회 및 정렬
CREATE INDEX idx_li_date          ON LEG_INSTANCE (Date);
-- 예약 조회: 연락처 + 이름 동시 조건 (선택도 높은 연락처를 앞에)
CREATE INDEX idx_sr_phone_name    ON SEAT_RESERVATION (Customer_phone, Customer_name);
-- 예약 취소/상세: 예약번호로 묶인 구간들 조회
CREATE INDEX idx_sr_booking       ON SEAT_RESERVATION (Booking_code);

-- =====================================================================
-- 뷰
-- =====================================================================
-- 운항별 좌석 현황 (관리자 대시보드, 검색에서 공통 사용)
CREATE VIEW Leg_Status_View AS
SELECT
    LI.Flight_number, LI.Leg_number, LI.Date,
    F.Airline,
    FL.Departure_airport_code AS Sch_Dep_Airport,
    FL.Arrival_airport_code   AS Sch_Arr_Airport,
    FL.Scheduled_departure_time AS Sch_Dep_Time,
    FL.Scheduled_arrival_time   AS Sch_Arr_Time,
    LI.Departure_airport_code, LI.Arrival_airport_code,
    LI.Departure_time, LI.Arrival_time,
    LI.Airplane_id, A.Airplane_type_name,
    A.Total_number_of_seats AS Total_Seats,
    LI.Number_of_available_seats AS Available_Seats,
    A.Total_number_of_seats - LI.Number_of_available_seats AS Reserved_Seats
FROM LEG_INSTANCE LI
JOIN FLIGHT_LEG FL ON FL.Flight_number = LI.Flight_number AND FL.Leg_number = LI.Leg_number
JOIN FLIGHT F      ON F.Flight_number  = LI.Flight_number
JOIN AIRPLANE A    ON A.Airplane_id    = LI.Airplane_id;

-- 예약 상세 (사용자 예약 조회)
CREATE VIEW Reservation_Detail_View AS
SELECT
    SR.Booking_code, SR.Flight_number, SR.Leg_number, SR.Date, SR.Seat_number,
    SR.Customer_name, SR.Customer_phone, SR.User_id, SR.Fare_code, SR.Reserved_at,
    F.Airline,
    FL.Departure_airport_code, FL.Arrival_airport_code,
    FL.Scheduled_departure_time, FL.Scheduled_arrival_time,
    FA.Amount AS Fare_amount
FROM SEAT_RESERVATION SR
JOIN FLIGHT_LEG FL ON FL.Flight_number = SR.Flight_number AND FL.Leg_number = SR.Leg_number
JOIN FLIGHT F      ON F.Flight_number  = SR.Flight_number
LEFT JOIN FARE FA  ON FA.Flight_number = SR.Flight_number AND FA.Fare_code = SR.Fare_code;

-- =====================================================================
-- 예시 데이터 (운항일은 각 항공편 운항 요일에 맞춤)
-- =====================================================================
INSERT INTO AIRPORT VALUES
('ICN', 'Incheon International Airport', 'Incheon', 'Incheon'),
('GMP', 'Gimpo International Airport', 'Seoul', 'Seoul'),
('PUS', 'Gimhae International Airport', 'Busan', 'Busan'),
('LAX', 'Los Angeles International Airport', 'Los Angeles', 'California'),
('JFK', 'John F. Kennedy International Airport', 'New York', 'New York');

INSERT INTO AIRPLANE_TYPE VALUES
('Boeing 747', 416, 'Boeing'),
('Airbus A320', 150, 'Airbus'),
('Boeing 737', 180, 'Boeing'),
('TinyJet', 1, 'Custom');  -- 매진/동시성 테스트용 1석 기종

INSERT INTO AIRPLANE VALUES
(1001, 416, 'Boeing 747'),
(2001, 150, 'Airbus A320'),
(2002, 150, 'Airbus A320'),
(3001, 180, 'Boeing 737'),
(9001, 1, 'TinyJet');

INSERT INTO CAN_LAND VALUES
('Boeing 747', 'ICN'), ('Boeing 747', 'LAX'),
('Airbus A320', 'ICN'), ('Airbus A320', 'GMP'), ('Airbus A320', 'PUS'),
('Airbus A320', 'LAX'), ('Airbus A320', 'JFK'),
('Boeing 737', 'GMP'), ('Boeing 737', 'PUS'),
('TinyJet', 'GMP'), ('TinyJet', 'PUS');

INSERT INTO FLIGHT VALUES
('KE011', 'Korean Air', 'Mon,Wed,Fri,Sun'),
('KE081', 'Korean Air', 'Mon,Wed,Fri'),
('OZ201', 'Asiana Airlines', 'Tue,Thu,Sat'),
('LJ123', 'Jin Air', 'Mon,Tue,Wed,Thu,Fri,Sat,Sun'),
('CZ999', 'Custom Airlines', 'Sat');

INSERT INTO FARE VALUES
('KE011', 'Y', 1540000, '일반석'),
('KE011', 'F', 4560000, '일등석'),
('KE081', 'Y', 1690000, '일반석'),
('OZ201', 'Y', 123700, '일반석'),
('OZ201', 'S', 89000, '특가 · 환불 불가'),
('LJ123', 'E', 32200, '일반석'),
('CZ999', 'S', 12900, '단일 좌석');

INSERT INTO FLIGHT_LEG VALUES
('KE011', 1, 'ICN', '10:00:00', 'LAX', '08:00:00'),
('KE081', 1, 'ICN', '10:30:00', 'JFK', '11:20:00'),
('OZ201', 1, 'ICN', '15:30:00', 'PUS', '16:30:00'),
('OZ201', 2, 'PUS', '17:30:00', 'GMP', '18:30:00'),
('LJ123', 1, 'GMP', '08:00:00', 'PUS', '09:00:00'),
('CZ999', 1, 'GMP', '12:00:00', 'PUS', '13:00:00');

INSERT INTO LEG_INSTANCE (Flight_number, Leg_number, Date, Number_of_available_seats, Airplane_id) VALUES
('KE011', 1, '2026-11-20', 416, 1001),
('KE011', 1, '2026-11-22', 416, 1001),
('KE011', 1, '2026-11-27', 416, 1001),
('KE081', 1, '2026-11-20', 150, 2002),
('KE081', 1, '2026-11-27', 150, 2002),
('OZ201', 1, '2026-11-21', 150, 2001),
('OZ201', 2, '2026-11-21', 150, 2001),
('OZ201', 1, '2026-11-24', 150, 2001),
('OZ201', 2, '2026-11-24', 150, 2001),
('OZ201', 1, '2026-11-28', 150, 2001),
('OZ201', 2, '2026-11-28', 150, 2001),
('LJ123', 1, '2026-11-20', 180, 3001),
('LJ123', 1, '2026-11-21', 180, 3001),
('LJ123', 1, '2026-11-22', 180, 3001),
('LJ123', 1, '2026-11-28', 180, 3001),
('CZ999', 1, '2026-11-21', 1, 9001),
('CZ999', 1, '2026-11-28', 1, 9001);

-- 비밀번호: admin / 1234, testuser / 1234  (scrypt 해시)
INSERT INTO USER VALUES
('admin', 'scrypt$9b98ca2fa80d2b4965e1dbc1215d31de$42c420230718edac02783b08839378a7da39dc71a2c9dbc0f342ee8d6e95fabd', '관리자', NULL, TRUE),
('testuser', 'scrypt$b228185799f647cdf51d9d51c375fbf1$573f4bfff35a8d5d2340d52a1e507c2429b06b86f1d54273d3d613e90ee0c479', '김테스트', '010-1234-5678', FALSE);

-- 예시 예약 (좌석 수도 함께 맞춰 줌)
INSERT INTO SEAT_RESERVATION (Flight_number, Leg_number, Date, Seat_number, Customer_name, Customer_phone, Booking_code, Fare_code, User_id) VALUES
('OZ201', 1, '2026-11-21', '3A', '김테스트', '010-1234-5678', 'BK7Q2M4X', 'Y', 'testuser'),
('OZ201', 2, '2026-11-21', '3A', '김테스트', '010-1234-5678', 'BK7Q2M4X', 'Y', 'testuser'),
('OZ201', 1, '2026-11-21', '3B', '이승객', '010-2222-3333', 'BK9H3R8P', 'S', NULL),
('OZ201', 1, '2026-11-21', '5C', '박승객', '010-4444-5555', 'BK2L6W1Z', 'Y', NULL);
UPDATE LEG_INSTANCE SET Number_of_available_seats = Number_of_available_seats - 3
 WHERE Flight_number = 'OZ201' AND Leg_number = 1 AND Date = '2026-11-21';
UPDATE LEG_INSTANCE SET Number_of_available_seats = Number_of_available_seats - 1
 WHERE Flight_number = 'OZ201' AND Leg_number = 2 AND Date = '2026-11-21';
