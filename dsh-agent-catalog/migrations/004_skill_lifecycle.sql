-- Do not silently rename or remove pre-existing duplicate names. Resolve them before upgrading.
CREATE UNIQUE INDEX skill_tenant_name ON catalog.skills(tenant_id,slug);
ALTER TABLE catalog.skills ADD COLUMN deleted boolean NOT NULL DEFAULT false;
ALTER TABLE catalog.skills ADD CONSTRAINT deleted_skill_inactive CHECK(NOT deleted OR NOT active);
INSERT INTO catalog.schema_migrations(version) VALUES(4);
