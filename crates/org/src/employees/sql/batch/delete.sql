-- employees/service.ts:401-408 삭제(행은 남기고 deleted_at을 채운다).
UPDATE "employees" SET "deleted_at" = $2, "row_version" = $3, "updated_at" = $2 WHERE "id" = $1
