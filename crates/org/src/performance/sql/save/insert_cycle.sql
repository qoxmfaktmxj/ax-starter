-- performance/service.ts:227-232 평가 기간 등록. 날짜는 TS처럼 문자열을 DB가 읽는다.
INSERT INTO "performance_cycles" ("org_id", "title", "begins_on", "ends_on", "criteria")
VALUES ($1, $2, $3::text::date, $4::text::date, $5)
RETURNING "id"
