-- 018: в полнотекстовом индексе каталога вес A — только у самого названия (без пояснения в скобках,
-- с синонимами), всё остальное (пояснение, направление) — вес D. Покрытие слов запроса считается по
-- весу A: «узи» не находит «Пункция щитовидной железы (пункция, УЗИ, цитология)», а «узи» → «уз:*»
-- не засчитывается за «лимфатических узлов» из описания КТ.
-- name_text заполняет CatalogIndexer (пусто — берётся title). После миграции — переиндексация
-- (CATALOG_REINDEX_ON_BOOT или cli/catalog-reindex). Идемпотентно.

ALTER TABLE catalog_index ADD COLUMN IF NOT EXISTS name_text TEXT NOT NULL DEFAULT '';

DROP INDEX IF EXISTS idx_catalog_index_tsv;
ALTER TABLE catalog_index DROP COLUMN IF EXISTS tsv;
ALTER TABLE catalog_index ADD COLUMN tsv TSVECTOR GENERATED ALWAYS AS (
  setweight(to_tsvector('russian', CASE WHEN name_text <> '' THEN name_text ELSE title END), 'A') ||
  setweight(to_tsvector('russian', search_text), 'D')
) STORED;
CREATE INDEX IF NOT EXISTS idx_catalog_index_tsv ON catalog_index USING GIN (tsv);
